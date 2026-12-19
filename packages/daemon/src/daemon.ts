import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { PromptDeliveryModeSchema, AcpDetectRequestSchema, type DetectedAcpPreset, ProviderApiSchema, MainAgentRuntimeResponseSchema, MainAgentRuntimeSwitchRequestSchema, type MainAgentRuntime, generateId, type Approval, type BoardCard } from '@hitch/shared'
import { compileRole, createEnvSecretProvider, loadVault, resolveSecretString, validateVault } from '@hitch/core-assets'
import { createBlackboard, startBlackboardMcpServer, type Blackboard } from '@hitch/core-blackboard'
import { loadPlaybooks, Orchestrator, Reflector, ReflectorScanOptionsSchema, type ReflectorAnalyzer, validatePlaybook, type OrchestratorOptions } from '@hitch/core-orchestrator'
import { MainAgent, MainAgentSessionManager, type MainAgentOptions, type MainToolApprovalHandler, type SquadApprovalController } from '@hitch/main-agent'
import { AcpSessionDriver, detectAcpPresets, detectHerdrCli, HerdrSessionDriver, pickPreferredAcpPreset, WorktreeManager } from '@hitch/core-drivers'
import { readRuntime, saveRuntime } from './runtime-file.js'
import { serveWeb } from './web.js'
import { DaemonConfigSchema } from './config.js'
import { EventStreamHub, seq } from './event-stream.js'
import { NodeRegistry } from './node-registry.js'
import { RemoteJobs } from './remote-jobs.js'
import { body, checkMethod, HttpError, json, pathId } from './http.js'
import { chatRoute } from './routes/sessions.js'
import { nodeRoute } from './routes/nodes.js'
import { TaskScheduler } from './scheduler.js'
import { TaskBoard } from './board.js'
import { reviewCard } from './board-review.js'
import { absoluteProject, boardRoute } from './routes/board.js'

export interface DaemonOptions extends Partial<Pick<OrchestratorOptions,
  'vault' | 'worktreeManager' | 'driverFactory' | 'secretProvider' | 'repoRulesMd'>>,
  Partial<Pick<MainAgentOptions, 'model' | 'provider' | 'env' | 'streamFn' | 'getApiKey'>> {
  config: z.input<typeof DaemonConfigSchema>
  reflectorAnalyzer?: ReflectorAnalyzer
  board?: Blackboard
  playbooks?: ReturnType<typeof loadPlaybooks>
  mainAgent?: Pick<MainAgent, 'prompt'> & Partial<Pick<MainAgent, 'close' | 'getRuntimeInfo' | 'isRunning' | 'getCompiledConfigHash'>>
}
const nonempty = z.string().min(1)
const goal = z.strictObject({ title: nonempty, goal_md: nonempty, created_by: nonempty.optional() })
const runInput = goal.extend({ cwd: absoluteProject.optional() })
const cursor = z.strictObject({ afterSeq: seq.optional(), taskId: nonempty.optional() })
const decision = z.strictObject({ status: z.enum(['approved', 'rejected']), decision_note: z.string().optional(),
  decided_via: nonempty.optional() })
const digest = (s: string) => createHash('sha256').update(s).digest()
const roleBookId = (id: string) => /^[a-zA-Z0-9_-]+$/.test(id) ? 'role-' + id : 'encoded-role-' + Buffer.from(id).toString('base64url')

export class HitchDaemon {
  readonly config
  private vault
  private books
  private board
  private taskBoard
  private nodes
  private reflector
  private remoteJobs
  private leaseTimer?: NodeJS.Timeout
  private gcTimer?: NodeJS.Timeout
  private collecting?: Promise<void>
  private scheduler
  private events
  private mcp?: Awaited<ReturnType<typeof startBlackboardMcpServer>>
  private engine!: Orchestrator
  private agent?: DaemonOptions['mainAgent']
  private detectedPresets: DetectedAcpPreset[] = []
  private autoConfigured = false
  private switching = false
  private chats!: MainAgentSessionManager
  private selected?: MainAgentRuntime
  private toolApprovals = new Map<string, { row: Omit<Approval, 'task_id'> & { task_id: string | null; sessionId: string }
    finish(status: 'approved' | 'rejected' | 'expired', note?: string, via?: string): void }>()
  private stop = new AbortController()
  private requests = new Set<Promise<void>>()
  private server = createServer((req, res) => {
    const done = this.route(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500
      const message = this.diagnostic(error)
      if (status >= 500) console.error(`Daemon HTTP ${status}: ${message}`)
      json(res, { error: status === 500 ? 'Internal server error' : message }, status)
    })
    this.requests.add(done)
    void done.finally(() => this.requests.delete(done))
  })
  private readonly instanceId = randomUUID()
  private startedAt = Date.now()
  private starting?: Promise<{ host: string; port: number; url: string }>
  private closing?: Promise<void>

  constructor(private options: DaemonOptions) {
    this.config = DaemonConfigSchema.parse(options.config)
    this.vault = options.vault ?? loadVault(this.config.vaultDir)
    this.books = this.readBooks()
    for (const book of this.books.values()) validatePlaybook(book, this.vault)
    this.board = options.board ?? createBlackboard(join(this.config.runtimeDir, 'blackboard.sqlite'))
    this.reflector = new Reflector({
      repoRoot: this.config.repoRoot,
      vaultDir: this.config.vaultDir,
      board: this.board,
      analyzer: options.reflectorAnalyzer,
      reportsDir: join(this.config.runtimeDir, 'reflections'),
    })
    this.scheduler = new TaskScheduler(this.config.maxConcurrentPlaybooks)
    this.nodes = new NodeRegistry(this.config.nodeHeartbeatTimeoutMs)
    this.nodes.register({ id: 'local', tags: ['primary-hub', 'mac-local'], maxConcurrency: this.config.maxConcurrentPlaybooks })
    this.events = new EventStreamHub(this.board.events)
    this.taskBoard = new TaskBoard({ board: this.board, vault: this.vault, scheduler: this.scheduler, signal: this.stop.signal,
      schedule: this.schedule.bind(this), notify: () => this.events.notify(),
      canReview: () => !!this.agent && !this.switching,
      review: (card, signal) => reviewCard(card, { ...this.agentOptions(), runtime: this.selected }, signal,
        this.options.mainAgent === this.agent ? this.options.mainAgent : undefined),
      diagnostic: error => this.diagnostic(error) })
    this.remoteJobs = new RemoteJobs(this.board, this.vault, this.nodes, this.config.runtimeDir, () => this.events.notify(),
      this.scheduler, options.repoRulesMd)
  }

  private readBooks() {
    const dir = this.config.playbooksDir
    return this.options.playbooks ?? (this.options.config.playbooksDir === undefined && !lstatSync(dir, { throwIfNoEntry: false })
      ? new Map<string, ReturnType<typeof validatePlaybook>>() : loadPlaybooks(dir))
  }
  start() {
    if (this.stop.signal.aborted) throw new Error('Daemon closed')
    return this.starting ??= this.listen().catch(async error => {
      await this.release()
      throw error
    })
  }
  private async listen() {
    const { host, repoRoot } = this.config
    this.mcp = await startBlackboardMcpServer(this.board, { host })
    this.remoteJobs.mcp = this.mcp
    this.remoteJobs.recover()
    this.engine = new Orchestrator({ ...this.options, vault: this.vault, board: this.board, repoRoot,
      driverFactory: this.options.driverFactory ?? (role => {
        const preset = role.runtime.cli_preset!
        const providers = this.vault.acps?.providers
        if (!providers || !Object.hasOwn(providers, preset)) return new AcpSessionDriver(preset)
        const provider = providers[preset]!
        const secrets = this.options.secretProvider ?? createEnvSecretProvider(this.options.env)
        const env = Object.fromEntries(Object.entries(provider.env).map(([key, value]) => {
          const { resolved, missing } = resolveSecretString(value, secrets)
          if (missing.length) throw new Error('Missing provider configuration: ' + key)
          return [key, resolved]
        }))
        return new AcpSessionDriver({ command: provider.command, args: provider.args, env })
      }),
      blackboardMcp: this.mcp, snapshotsDir: join(this.config.runtimeDir, 'snapshots') })
    this.refreshDetection()
    this.agent = this.options.mainAgent ?? this.startupAgent()
    this.chats = this.createChats()
    if (this.config.worktreeRetentionHours) {
      const collect = () => this.collecting ??= this.pruneWorktrees()
        .catch(error => console.error('Worktree GC:', this.diagnostic(error))).finally(() => { this.collecting = undefined })
      await collect()
      this.gcTimer = setInterval(collect, 3600000).unref()
    }
    this.server.listen(this.config.port, host)
    await once(this.server, 'listening')
    this.recoverLocalTasks()
    this.leaseTimer = setInterval(() => this.remoteJobs.expire(), this.config.nodeHeartbeatTimeoutMs)
    this.startedAt = Date.now()
    const { address, port, family } = this.server.address() as AddressInfo
    return { host, port, url: 'http://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + port }
  }
  private async pruneWorktrees() {
    const { repoRoot, worktreeRetentionHours } = this.config
    const retention = worktreeRetentionHours * 3600000
    const tasks = this.board.tasks.list()
    const retainTaskIds = new Set(tasks.filter(task => !['completed', 'cancelled', 'failed'].includes(task.status)).map(task => task.id))
    for (const card of this.board.kanban.cards()) {
      if (card.task_id && card.status !== 'done') retainTaskIds.add(card.task_id)
    }
    const roots = new Set([repoRoot, ...tasks.filter(task => task.worktree_path && task.repo_path).map(task => task.repo_path!)])
    for (const root of roots) {
      if (!lstatSync(join(root, '.runtime/worktrees'), { throwIfNoEntry: false })) continue
      await new WorktreeManager().pruneStaleWorktrees({ repoRoot: root, retainTaskIds, checkCleanOnly: true,
        eligible: id => {
          const task = this.board.tasks.getById(id)
          if (!task || (task.repo_path ?? repoRoot) !== root || this.scheduler.has(id) || !['completed', 'cancelled', 'failed'].includes(task.status)) return false
          return Date.now() - task.updated_at > retention * (task.status === 'failed' ? 3 : 1)
        },
        onRemoved: (task_id, path) => {
          this.board.events.append({ task_id, event_type: 'worktree_gc_cleaned', payload_json: JSON.stringify({ path }) })
          this.events.notify()
        } })
    }
  }
  private startupAgent() {
    const { env, model, provider } = this.options
    const role = this.vault.roles.get('main')
    const driver = env?.HITCH_MAIN_DRIVER ?? role?.runtime.driver
    const configured = () => driver === 'pi' && !model && !provider ? undefined :
      this.makeAgent(MainAgentRuntimeSwitchRequestSchema.parse(driver === 'acp'
        ? { driver, cliPreset: env?.HITCH_MAIN_CLI_PRESET ?? role?.runtime.cli_preset } : { driver, provider }))
    if (env?.HITCH_MAIN_DRIVER !== undefined) return configured()
    if (!role) return undefined
    if (model || provider || env?.HITCH_PROVIDER_API_KEY !== undefined || env?.HITCH_MODEL_API_KEY !== undefined ||
      env?.HITCH_PROVIDER_NAME !== undefined) return configured()
    const saved = readRuntime(this.config.runtimeDir)
    if (saved) {
      try { return this.makeAgent(saved) }
      catch (error) {
        if (!(error instanceof HttpError && error.status === 400) &&
          !(error instanceof Error && error.message === 'Missing configured model key')) throw error
        console.error('Cannot restore main-agent-runtime.json: ' + this.diagnostic(error))
      }
    }
    if (role.runtime.driver !== 'pi') return configured()
    const preferred = pickPreferredAcpPreset(this.detectedPresets)
    if (!preferred) return undefined
    const agent = this.makeAgent({ driver: 'acp', cliPreset: preferred.preset })
    this.autoConfigured = true
    this.recordRuntime(agent)
    return agent
  }
  private recordRuntime(agent: MainAgent) {
    this.board.events.append({ event_type: 'main_agent_runtime_changed', payload_json: JSON.stringify(agent.getRuntimeInfo()) })
    this.events.notify()
  }
  private redact(message: string) {
    const secrets = [this.config.authToken, this.options.provider?.apiKey,
      ...Object.entries({ ...process.env, ...this.options.env }).filter(([key]) => /TOKEN|SECRET|API_?KEY|PASSWORD/i.test(key)).map(([, value]) => value)]
    for (const secret of secrets.filter((s): s is string => !!s).sort((a, b) => b.length - a.length)) {
      message = message.replaceAll(secret, '[REDACTED]')
    }
    return message.replace(/\bBearer\s+[^\s,"'}]+/gi, 'Bearer [REDACTED]')
      .replace(/((?:api[-_]?key|token|password|secret)["']?\s*(?:[:=]\s*|\s+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,}]+)/gi, '$1[REDACTED]')
  }
  private diagnostic(error: unknown) {
    return this.redact(error instanceof Error ? error.message : String(error)).replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 512)
  }
  private refreshDetection() {
    this.detectedPresets = detectAcpPresets(this.options.env, { customProviders: this.vault.acps?.providers }).map(item => ({ ...item,
      command: this.redact(item.command), resolvedPath: item.resolvedPath && this.redact(item.resolvedPath),
      reason: item.reason && this.redact(item.reason), args: item.args.map((arg, i) =>
        /(?:api[-_]?key|token|password|secret|authorization)$/i.test(item.args[i - 1] ?? '') ? '[REDACTED]' : this.redact(arg)) }))
  }
  private async projectRoot(cwd?: string) {
    if (!cwd) return this.config.repoRoot
    try { return await new WorktreeManager().repositoryRoot(cwd) }
    catch (cause) { throw new HttpError(400, 'Cannot resolve session Git repository: ' + this.diagnostic(cause)) }
  }
  private agentOptions() {
    const { model, provider, streamFn, getApiKey, secretProvider, driverFactory, env } = this.options
    return { vault: this.vault, vaultDir: this.config.vaultDir, repoRoot: this.config.repoRoot, board: this.board,
      model, provider, streamFn, getApiKey, secretProvider, driverFactory, env,
      dispatcher: {
        dispatchPlaybook: async p => this.dispatch(p.playbookId, { title: p.title, goal_md: p.goalMd,
          created_by: p.createdBy ?? 'main-agent', repo_path: await this.projectRoot(p.cwd) }),
        dispatchRole: async p => this.dispatchRole(p.roleId, { title: p.title, goal_md: p.goalMd,
          created_by: 'main-agent', repo_path: await this.projectRoot(p.cwd) }) },
      approvalController: { listPending: () => this.board.approvals.listPending(), decide: this.decide.bind(this) } } satisfies MainAgentOptions
  }
  private createChats() {
    const manager = new MainAgentSessionManager({ ...this.agentOptions(), runtime: this.selected, notify: () => this.events.notify(),
      terminalFor: (session, onAttention) => {
        if (!session.id.startsWith('hc-')) return
        const fallback = this.vault.acps?.providers[session.cli_preset!]?.fallback
        if (!fallback) throw new HttpError(400, 'No registered interactive CLI')
        return env => new HerdrSessionDriver({ sessionId: session.id, cli: { ...fallback, env }, env: this.options.env, onAttention })
      },
      approval: this.requestToolApproval.bind(this) })
    const previous = this.board.chatSessions.getById('default')
    const runtime = this.selected
    if (previous && runtime) {
      const preset = runtime.driver === 'acp' ? runtime.cliPreset : null
      if (previous.driver !== runtime.driver || previous.cli_preset !== preset) this.board.chatSessions.update('default', {
        driver: runtime.driver, cli_preset: preset, external_session_id: null, model_id: null, mode_id: null })
    }
    return manager
  }
  private makeAgent(runtime: MainAgentRuntime) {
    const { model, provider, env } = this.options
    if (runtime.driver === 'acp' && !this.detectedPresets.map(item => item.preset).includes(runtime.cliPreset)) throw new HttpError(400, 'Unknown ACP preset')
    if (runtime.driver === 'pi' && !runtime.provider) {
      const profile = this.vault.roles.get('main')?.runtime.model_profile
      if ((!model && !provider) || (runtime.modelProfile && runtime.modelProfile !== profile)) throw new HttpError(400, 'Unknown Pi model profile')
      runtime = { ...runtime, provider }
    }
    const agent = new MainAgent({ ...this.agentOptions(), runtime, env: runtime.driver === 'pi' ? {} : env })
    this.selected = runtime
    return agent
  }
  private runtimeInfo() {
    return MainAgentRuntimeResponseSchema.parse({ available: !!this.agent, running: this.chats.isRunning() || !!this.agent?.isRunning?.(),
      runtime: this.agent?.getRuntimeInfo?.() ?? null, compiledConfigHash: this.agent?.getCompiledConfigHash?.() ?? null,
      presets: this.detectedPresets.map(item => item.preset), detectedPresets: this.detectedPresets, autoConfigured: this.autoConfigured,
      roles: [...this.vault.roles.values()].map(({ id, name, kind, runtime }) => ({ id, name, kind, driver: runtime.driver, cliPreset: runtime.cli_preset })),
      hostInfo: { hostname: hostname(), platform: process.platform, arch: process.arch, mode: this.config.mode,
        port: (this.server.address() as AddressInfo).port },
      providerApis: ProviderApiSchema.options })
  }
  private dispatch(id: string, data: z.output<typeof goal> & { repo_path?: string }, book = this.books.get(id)) {
    this.stop.signal.throwIfAborted()
    if (!book) throw new HttpError(404, 'Unknown playbook')
    if (this.options.env?.HITCH_SERVER_DIR && data.repo_path === this.config.repoRoot &&
        book.stages.some(stage => stage.kind === 'role' && this.vault.roles.get(stage.role_id)?.workspace.isolation === 'git_worktree') &&
        !lstatSync(join(this.config.repoRoot, '.git'), { throwIfNoEntry: false }))
      throw new HttpError(400, 'Select a Git project on the server or pass its absolute path with --cwd')
    const task = this.board.tasks.create({ ...data, created_by: data.created_by ?? 'api', playbook_id: id,
      current_stage: book.initial_stage, repo_path: data.repo_path ?? this.config.repoRoot })
    this.schedule(task.id, book)
    this.events.notify()
    return { taskId: task.id, status: task.status, currentStage: task.current_stage }
  }
  private schedule(taskId: string, book: ReturnType<typeof validatePlaybook>, card?: BoardCard) {
    const job = this.scheduler.enqueue(taskId, async signal => {
      if (card) {
        const task = this.board.tasks.getById(taskId)!
        if (task.repo_path !== card.repo_path || await this.projectRoot(card.repo_path) !== card.repo_path)
          throw new Error('项目目录已变更，请检查 Bot 绑定')
        if (task.worktree_path)
          await new WorktreeManager().assertTaskWorktree(card.repo_path, taskId, task.worktree_path, signal)
        this.taskBoard.checkAssignment(card, book)
        signal.throwIfAborted()
      }
      this.board.events.append({ task_id: taskId, event_type: 'task_started', payload_json: '{}' })
      return this.engine.runPlaybook(book, { taskId }, signal)
    })
    void job.promise.then(() => {
      this.taskBoard.finished(card)
    }, (error: unknown) => {
      if (this.stop.signal.aborted) return
      if (this.board.tasks.getById(taskId)?.status === 'queued') this.board.tasks.updateStatus(taskId, 'failed')
      this.board.events.append({ task_id: taskId, event_type: 'dispatch_error', payload_json: JSON.stringify(this.diagnostic(error)) })
      this.taskBoard.finished(card, error)
    }).catch(error => console.error('Task completion:', this.diagnostic(error)))
  }
  private recoverLocalTasks() {
    const pending = this.board.approvals.listPending()
    const cards = this.board.kanban.cards()
    const tasks = this.board.tasks.list().filter(task => task.playbook_id &&
      ['queued', 'running', 'awaiting_approval'].includes(task.status))
    // Reattach existing gates before new work can occupy all scheduler slots.
    tasks.sort((a, b) => Number(b.status === 'awaiting_approval') - Number(a.status === 'awaiting_approval'))
    for (const task of tasks) {
      const id = task.playbook_id!
      const role = [...this.vault.roles.values()].find(candidate => candidate.kind === 'specialist' && roleBookId(candidate.id) === id)
      const card = cards.find(row => row.task_id === task.id)
      const approvals = pending.filter(row => row.task_id === task.id)
      // Pending board work must go through binding and capacity checks again after restart.
      if (card && task.status === 'queued' && !approvals.length) continue
      const book = card ? undefined : this.books.get(id) ?? (role && this.roleBook(role.id))
      const gate = approvals[0]
      const resumable = task.status === 'awaiting_approval' && approvals.length === 1 &&
        gate?.source === 'playbook_gate' && JSON.parse(gate.payload_json)?.stage === task.current_stage &&
        book?.stages.some(stage => stage.id === task.current_stage && stage.kind === 'approval_gate')
      if (book && (resumable || (task.status === 'queued' && !approvals.length))) {
        this.schedule(task.id, book)
        continue
      }
      const reason = book ? 'Daemon restarted during local execution' : 'Playbook unavailable after restart'
      for (const approval of approvals) {
        this.board.approvals.decide(approval.id, { status: 'expired', decision_note: reason })
        this.board.events.append({ task_id: task.id, run_id: approval.run_id, event_type: 'approval_decided',
          payload_json: JSON.stringify({ approval_id: approval.id, status: 'expired', decision_note: reason }) })
      }
      for (const run of this.board.runs.listByTask(task.id)) {
        if (run.ended_at === null) this.board.runs.finish(run.id, { status: 'aborted', error_summary: reason,
          cost_usd: run.cost_usd, usage_json: run.usage_json })
      }
      this.board.tasks.updateStatus(task.id, 'failed')
      this.board.events.append({ task_id: task.id, event_type: 'dispatch_error', payload_json: JSON.stringify(reason) })
    }
    this.taskBoard.recover(cards)
  }
  private requestToolApproval(sessionId: string, { taskId, actionSummary, payload }: Parameters<MainToolApprovalHandler['requestApproval']>[0], signal: AbortSignal)
    : ReturnType<MainToolApprovalHandler['requestApproval']> {
    this.stop.signal.throwIfAborted()
    const id = generateId()
    const row = { id, sessionId, task_id: taskId ?? null, run_id: null, source: 'main_agent_tool' as const,
      action_summary: actionSummary, payload_json: JSON.stringify(payload), status: 'pending' as const,
      created_at: Date.now(), decided_at: null, decision_note: null, decided_via: null }
    this.board.events.append({ task_id: row.task_id, event_type: 'approval_requested',
      payload_json: JSON.stringify({ sessionId, approval_id: id, source: row.source, action_summary: actionSummary }) })
    return new Promise(resolve => {
      const expire = () => this.toolApprovals.get(id)?.finish('expired')
      signal.addEventListener('abort', expire, { once: true })
      this.toolApprovals.set(id, { row, finish: (status, note, via) => {
        this.board.events.append({ task_id: row.task_id, event_type: 'approval_decided',
          payload_json: JSON.stringify({ sessionId, approval_id: id, status, decision_note: note, decided_via: via }) })
        signal.removeEventListener('abort', expire)
        this.toolApprovals.delete(id)
        resolve({ status, decisionNote: note })
        this.events.notify()
      } })
      this.events.notify()
    })
  }

  private decide(id: string, input: Parameters<SquadApprovalController['decide']>[1]) {
    const approval = this.board.approvals.getById(id)
    if (!approval) throw new HttpError(404, 'Unknown approval')
    if (approval.status !== 'pending') throw new HttpError(409, 'Approval already decided')
    if (!this.engine.approvalGate.isWaiting(id)) throw new HttpError(503, 'Approval waiting for a scheduler slot')
    const result = this.engine.approvalGate.resolveApproval(id, input)
    this.events.notify()
    return result
  }
  private async route(req: IncomingMessage, res: ServerResponse) {
    // Strip the absolute-form authority without normalizing path segments before static validation.
    const rawPath = req.url!.split('?', 1)[0]!
    const path = rawPath.replace(/^https?:\/\/[^/]+/i, '') || '/'
    if (path !== '/health' && path !== '/api' && !path.startsWith('/api/')) {
      return serveWeb(this.config.webDistDir, path, req.method, res)
    }
    const origin = req.headers.origin
    if (origin && this.config.corsOrigins?.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin)
      res.setHeader('Vary', 'Origin')
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Last-Event-ID')
      res.setHeader('Access-Control-Allow-Methods', path.startsWith('/api/main-agent/sessions') ? 'GET, POST, PATCH, DELETE, OPTIONS' : 'GET, POST, OPTIONS')
      if (req.method === 'OPTIONS' && path !== '/api') { res.writeHead(204).end(); return }
    }
    const token = this.config.authToken
    if (token && path !== '/health' && !timingSafeEqual(digest(req.headers.authorization ?? ''), digest('Bearer ' + token))) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      throw new HttpError(401, 'Bearer authentication required')
    }
    const queries = Object.fromEntries(new URL(req.url!, 'http://localhost').searchParams)
    if (/^\/api\/(board|bots)(\/|$)/.test(path))
      return boardRoute(req, res, path, queries, this.taskBoard, cwd => this.projectRoot(cwd))
    const chat = /^\/api\/main-agent\/sessions(?:\/([^/]+)(?:\/(prompt|read|cancel|config|promote|queue))?)?$/.exec(path)
    if (chat) {
      const input = req.method === 'POST' || req.method === 'PATCH' ? await body(req, true) : undefined
      return chatRoute(res, req.method!, chat, queries, input, {
        repo: this.board.chatSessions, chats: this.chats, vault: this.vault, detectedPresets: this.detectedPresets,
        env: this.options.env, switching: this.switching,
      })
    }
    if (path.startsWith('/api/nodes/')) return nodeRoute(req, res, path, queries, this.nodes, this.remoteJobs)
    const get = ['/api/main-agent/runtime', '/api/reflector/reports', '/health', '/api/vault/check', '/api/playbooks', '/api/tasks', '/api/approvals', '/api/events', '/api/events/stream', '/api/nodes']
    const task = /^\/api\/tasks\/([^/]+)$/.exec(path)
    const roleRun = /^\/api\/roles\/([^/]+)\/run$/.exec(path)
    const run = roleRun ?? /^\/api\/playbooks\/([^/]+)\/run$/.exec(path)
    const decide = /^\/api\/approvals\/([^/]+)\/decide$/.exec(path)
    const acceptsGet = task || get.includes(path)
    const acceptsPost = run || decide ||
      ['/api/main-agent/runtime', '/api/main-agent/runtime/detect', '/api/reflector/run', '/api/vault/compile', '/api/main-agent/prompt'].includes(path)
    checkMethod(req, res, !!acceptsGet, !!acceptsPost)
    if (!path.startsWith('/api/events')) z.strictObject({}).parse(queries)
    const input = req.method === 'POST' ? await body(req, path === '/api/reflector/run' || path === '/api/main-agent/runtime/detect') : undefined
    if (path === '/api/reflector/reports') return json(res, this.reflector.listReports())
    if (path === '/api/reflector/run') {
      const reflection = await this.reflector.reflect(ReflectorScanOptionsSchema.parse(input))
      this.events.notify()
      return json(res, reflection, reflection.error ? 422 : 200)
    }
    if (task) {
      const row = this.board.tasks.getById(pathId(task))
      if (!row) throw new HttpError(404, 'Unknown task')
      return json(res, { task: row, runs: this.board.runs.listByTask(row.id),
        artifacts: this.board.artifacts.listByTask(row.id), timeline: this.board.events.taskTimeline(row.id) })
    }
    if (run) {
      const id = pathId(run)
      const { cwd, ...fields } = runInput.parse(input)
      const data = { ...fields, repo_path: await this.projectRoot(cwd) }
      return json(res, roleRun ? this.dispatchRole(id, data) : this.dispatch(id, data), 202)
    }
    if (decide) {
      const d = decision.parse(input)
      const id = pathId(decide)
      const pending = this.toolApprovals.get(id)
      if (pending) {
        const { row, finish } = pending
        finish(d.status, d.decision_note, d.decided_via)
        return json(res, { ...row, status: d.status, decided_at: Date.now(),
          decision_note: d.decision_note ?? null, decided_via: d.decided_via ?? null })
      }
      return json(res, this.decide(id, { status: d.status, decisionNote: d.decision_note, decidedVia: d.decided_via }))
    }
    switch (path) {
      case '/api/vault/check': {
        try {
          const vault = this.options.vault ?? loadVault(this.config.vaultDir)
          const result = validateVault(vault)
          for (const book of this.readBooks().values()) validatePlaybook(book, vault)
          return json(res, result)
        } catch (error) {
          return json(res, { ok: false, errors: [{ path: this.config.vaultDir, message: String(error) }] })
        }
      }
      case '/api/vault/compile': {
        const { role } = z.strictObject({ role: nonempty }).parse(input)
        const vault = this.options.vault ?? loadVault(this.config.vaultDir)
        if (!vault.roles.has(role)) throw new HttpError(404, 'Unknown role')
        const compiled = compileRole(vault, { roleId: role, repoRulesMd: this.options.repoRulesMd })
        for (const server of Object.values(compiled.snapshot.mcpServers)) {
          if (server.transport === 'streamable_http' && !server.url.startsWith('secret://'))
            server.url = new URL(server.url).origin
        }
        const preview = JSON.stringify(compiled, (key, value: unknown) => {
          if ((key === 'env' || key === 'headers') && value && typeof value === 'object' && !Array.isArray(value))
            return Object.fromEntries(Object.keys(value).map(name => [name, '[REDACTED]']))
          return typeof value === 'string' ? value.replace(/secret:\/\/[A-Za-z0-9_-]+/g, '[REDACTED]') : value
        })
        return json(res, JSON.parse(preview))
      }
      case '/health':
      case '/api/nodes': {
        const stats = this.scheduler.getStats()
        this.nodes.heartbeat('local', { platform: process.platform, detectedPresets: this.detectedPresets,
          herdrAvailable: detectHerdrCli(this.options.env).available, workload: { activeRuns: stats.active, queuedRuns: stats.queued } })
        const nodes = this.nodes.list()
        return json(res, path === '/api/nodes' ? nodes : { status: 'ok', instanceId: this.instanceId, pid: process.pid, mode: this.config.mode,
          port: (this.server.address() as AddressInfo).port, uptimeMs: Date.now() - this.startedAt,
          nodes: nodes.map(({ detectedPresets, ...node }) => node), scheduler: stats,
          pendingApprovals: this.board.approvals.listPending().length + this.toolApprovals.size })
      }
      case '/api/playbooks': return json(res, Array.from(this.books.values(), ({ id, name }) => ({ id, name })))
      case '/api/tasks': return json(res, this.board.tasks.list())
      case '/api/approvals': return json(res, [...this.board.approvals.listPending(), ...[...this.toolApprovals.values()].map(item => item.row)])
      case '/api/events': {
        const q = cursor.extend({ limit: seq.pipe(z.int().positive()).optional() }).parse(queries)
        return json(res, this.events.listAfterSeq({ ...q, afterSeq: q.afterSeq ?? 0 }))
      }
      case '/api/events/stream': {
        const { live, ...position } = cursor.extend({ live: z.literal('true').optional() }).parse(queries)
        if (live) position.afterSeq = this.board.chatSessions.eventCursor()
        return this.events.handleSse(req, res, position)
      }
      case '/api/main-agent/runtime/detect': {
        const request = AcpDetectRequestSchema.safeParse(input)
        if (!request.success) throw new HttpError(400, 'Expected an optional boolean autoConnect field')
        this.refreshDetection()
        if (request.data.autoConnect) {
          this.ensureIdle()
          const preferred = pickPreferredAcpPreset(this.detectedPresets)
          if (preferred) await this.switchRuntime({ driver: 'acp', cliPreset: preferred.preset }, true)
        }
        return json(res, this.runtimeInfo())
      }
      case '/api/main-agent/runtime': {
        if (req.method === 'GET') return json(res, this.runtimeInfo())
        const parsed = MainAgentRuntimeSwitchRequestSchema.safeParse(input)
        if (!parsed.success) throw new HttpError(400, 'Invalid runtime configuration: check preset, provider API, model and base URL')
        const runtime = parsed.data
        if (runtime.driver === 'acp' && (runtime.command !== undefined || runtime.args !== undefined)) throw new HttpError(400, 'Local ACP overrides only')
        this.ensureIdle()
        await this.switchRuntime(runtime, false)
        return json(res, this.runtimeInfo())
      }
      case '/api/main-agent/prompt': {
        const { text, sessionId, deliveryMode } = z.strictObject({ text: nonempty, sessionId: nonempty.optional(), deliveryMode: PromptDeliveryModeSchema.optional() }).parse(input)
        if (!this.agent && !sessionId) throw new HttpError(503, 'Main agent unavailable')
        if (this.switching) throw new HttpError(409, 'Switching runtime')
        if (this.options.mainAgent === this.agent && this.agent && !sessionId) return json(res, await this.agent.prompt(text, { signal: this.stop.signal }))
        if (sessionId && !this.board.chatSessions.getById(sessionId)) throw new HttpError(404, 'Unknown session')
        if (!sessionId && !this.board.chatSessions.getById('default')) this.chats.createSession({ id: 'default' })
        try { json(res, await this.chats.submitPrompt(sessionId ?? 'default', text, { mode: deliveryMode })) }
        catch (error) {
          if (error instanceof Error && error.message === 'A prompt is already running') throw new HttpError(409, error.message)
          if (this.agent?.getRuntimeInfo?.().driver === 'acp') {
            const detail = this.diagnostic(error)
            const code = (error as NodeJS.ErrnoException)?.code
            if (code === 'ENOENT')
              throw new HttpError(503, detail + '. Install the CLI or switch the main agent preset.')
            throw new HttpError(code === 'ETIMEDOUT' ? 504 : 502, 'Main agent driver failed: ' + detail)
          }
          throw error
        } finally { this.events.notify() }
      }
    }
  }
  private roleBook(id: string) {
    const role = this.vault.roles.get(id)
    if (!role) throw new HttpError(404, 'Unknown role')
    if (role.kind !== 'specialist') throw new HttpError(400, 'Expected specialist role')
    return validatePlaybook({ id: roleBookId(id), name: role.name, initial_stage: 'run',
      stages: [{ kind: 'role', id: 'run', role_id: role.id, transitions: { ready_for_next: 'completed' } }] })
  }
  private dispatchRole(id: string, data: z.output<typeof goal> & { repo_path?: string }) {
    const book = this.roleBook(id)
    return this.dispatch(book.id, data, book)
  }
  private ensureIdle() {
    if (this.switching || this.chats.isRunning() || this.toolApprovals.size || this.agent?.isRunning?.() ||
        this.board.approvals.listPending().length || this.board.kanban.cards().some(card => card.status === 'reviewing'))
      throw new HttpError(409, 'Main agent is busy')
  }
  private async switchRuntime(runtime: MainAgentRuntime, autoConfigured: boolean) {
    const previousRuntime = this.selected
    let next: MainAgent
    try { next = this.makeAgent(runtime) }
    catch (error) {
      if (error instanceof Error && error.message === 'Missing configured model key') throw new HttpError(400, error.message)
      throw error
    }
    try { saveRuntime(this.config.runtimeDir, runtime) }
    catch (error) { this.selected = previousRuntime; await next.close(); throw error }
    const previous = this.agent
    this.agent = next
    this.autoConfigured = autoConfigured
    this.switching = true
    try { await this.chats.close(); this.chats = this.createChats(); this.recordRuntime(next); await previous?.close?.() }
    finally { this.switching = false }
  }
  close() {
    return this.closing ??= (async () => {
      if (this.starting) {
        try { await this.starting } catch { return } // Failed startup released its resources.
      }
      await this.release()
    })()
  }
  private async release() {
    clearInterval(this.leaseTimer)
    clearInterval(this.gcTimer)
    await this.collecting
    this.stop.abort()
    this.engine?.approvalGate.suspendPlaybookGates()
    for (const approval of this.toolApprovals.values()) approval.finish('expired')
    const closed = this.server.listening ? new Promise<void>((ok, fail) => this.server.close(e => e ? fail(e) : ok())) : undefined
    this.events.close()
    this.server.closeAllConnections()
    try { await Promise.all([closed, this.chats?.close(), this.scheduler.shutdown(), Promise.allSettled(this.requests)])
      await this.agent?.close?.()
      this.remoteJobs.shutdown()
    }
    finally { try { await this.mcp?.close() } finally { this.board.close() } }
  }
}
export function createDaemon(options: DaemonOptions) {
  try { return new HitchDaemon(options) }
  catch (error) { options.board?.close(); throw error }
}

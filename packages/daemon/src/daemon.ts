import { createHash, timingSafeEqual } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { CliPresetSchema, PromptDeliveryModeSchema, AcpDetectRequestSchema, type DetectedAcpPreset, ProviderApiSchema, MainAgentRuntimeResponseSchema, MainAgentRuntimeSwitchRequestSchema, type MainAgentRuntime, generateId, type Approval } from '@hitch/shared'
import { compileRole, createEnvSecretProvider, loadVault, resolveSecretString, validateVault } from '@hitch/core-assets'
import { createBlackboard, startBlackboardMcpServer, type Blackboard } from '@hitch/core-blackboard'
import { loadPlaybooks, Orchestrator, Reflector, ReflectorScanOptionsSchema, type ReflectorAnalyzer, validatePlaybook, type OrchestratorOptions } from '@hitch/core-orchestrator'
import { MainAgent, MainAgentSessionManager, type MainAgentOptions, type MainToolApprovalHandler, type SquadApprovalController } from '@hitch/main-agent'
import { AcpSessionDriver, detectAcpPresets, detectHerdrCli, HerdrSessionDriver, pickPreferredAcpPreset, WorktreeManager } from '@hitch/core-drivers'
import { readRuntime, saveRuntime } from './runtime-file.js'
import { serveWeb } from './web.js'
import { DaemonConfigSchema } from './config.js'
import { EventStreamHub, seq } from './event-stream.js'
import { NodeRegistry, heartbeat, registration } from './node-registry.js'
import { HttpError, RemoteJobs } from './remote-jobs.js'
import { TaskScheduler } from './scheduler.js'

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
const cursor = z.strictObject({ afterSeq: seq.optional(), taskId: nonempty.optional() })
const decision = z.strictObject({ status: z.enum(['approved', 'rejected']), decision_note: z.string().optional(),
  decided_via: nonempty.optional() })
const digest = (s: string) => createHash('sha256').update(s).digest()

function pathId(match: RegExpExecArray) {
  try { return decodeURIComponent(match[1]!) }
  catch { throw new HttpError(400, 'Invalid path parameter encoding') }
}

async function body(req: IncomingMessage, optional = false) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1024 * 1024) { req.resume(); throw new HttpError(413, 'Request body exceeds 1 MiB') }
    chunks.push(chunk)
  }
  if (optional && !size) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString()) as unknown }
  catch { throw new HttpError(400, 'Invalid JSON') }
}
function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
}

export class HitchDaemon {
  readonly config
  private vault
  private books
  private board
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
    this.leaseTimer = setInterval(() => this.remoteJobs.expire(), this.config.nodeHeartbeatTimeoutMs)
    this.startedAt = Date.now()
    const { address, port, family } = this.server.address() as AddressInfo
    return { host, port, url: 'http://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + port }
  }
  private async pruneWorktrees() {
    const { repoRoot, worktreeRetentionHours } = this.config
    const retention = worktreeRetentionHours * 3600000
    if (!lstatSync(join(repoRoot, '.runtime/worktrees'), { throwIfNoEntry: false })) return
    const retainTaskIds = new Set(this.board.tasks.list().filter(task => !['completed', 'cancelled', 'failed'].includes(task.status)).map(task => task.id))
    await new WorktreeManager().pruneStaleWorktrees({ repoRoot, retainTaskIds, checkCleanOnly: true,
      eligible: id => {
        const task = this.board.tasks.getById(id)
        if (!task || this.scheduler.has(id) || !['completed', 'cancelled', 'failed'].includes(task.status)) return false
        return Date.now() - task.updated_at > retention * (task.status === 'failed' ? 3 : 1)
      },
      onRemoved: (task_id, path) => {
        this.board.events.append({ task_id, event_type: 'worktree_gc_cleaned', payload_json: JSON.stringify({ path }) })
        this.events.notify()
      } })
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
  private agentOptions() {
    const { model, provider, streamFn, getApiKey, secretProvider, driverFactory, env } = this.options
    return { vault: this.vault, vaultDir: this.config.vaultDir, repoRoot: this.config.repoRoot, board: this.board,
      model, provider, streamFn, getApiKey, secretProvider, driverFactory, env,
      dispatcher: {
        dispatchPlaybook: async p => this.dispatch(p.playbookId, { title: p.title, goal_md: p.goalMd, created_by: p.createdBy ?? 'main-agent' }),
        dispatchRole: async p => this.dispatchRole(p.roleId, { title: p.title, goal_md: p.goalMd, created_by: 'main-agent' }) },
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
  private dispatch(id: string, data: z.output<typeof goal>, book = this.books.get(id)) {
    this.stop.signal.throwIfAborted()
    if (!book) throw new HttpError(404, 'Unknown playbook')
    const task = this.board.tasks.create({ ...data, created_by: data.created_by ?? 'api', playbook_id: id,
      current_stage: book.initial_stage, repo_path: this.config.repoRoot })
    const job = this.scheduler.enqueue(task.id, signal => this.engine.runPlaybook(book, { taskId: task.id }, signal))
    void job.promise.catch((error: unknown) => {
      if (this.board.tasks.getById(task.id)?.status === 'queued') this.board.tasks.updateStatus(task.id, 'cancelled')
      this.board.events.append({ task_id: task.id, event_type: 'dispatch_error', payload_json: JSON.stringify(String(error)) })
    }).finally(() => this.events.notify())
    this.events.notify()
    return { taskId: task.id, status: task.status, currentStage: task.current_stage }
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
    const chat = /^\/api\/main-agent\/sessions(?:\/([^/]+)(?:\/(prompt|read|cancel|config|promote|queue))?)?$/.exec(path)
    if (chat) return this.chatRoute(req, res, chat, queries)
    const get = ['/api/main-agent/runtime', '/api/reflector/reports', '/health', '/api/vault/check', '/api/tasks', '/api/approvals', '/api/events', '/api/events/stream', '/api/nodes']
    const task = /^\/api\/tasks\/([^/]+)$/.exec(path)
    const run = /^\/api\/playbooks\/([^/]+)\/run$/.exec(path)
    const roleRun = /^\/api\/roles\/([^/]+)\/run$/.exec(path)
    const decide = /^\/api\/approvals\/([^/]+)\/decide$/.exec(path)
    const beat = /^\/api\/nodes\/([^/]+)\/heartbeat$/.exec(path)
    const action = /^\/api\/nodes\/([^/]+)\/(unregister|jobs\/claim)$/.exec(path)
    const report = /^\/api\/nodes\/([^/]+)\/jobs\/([a-zA-Z0-9_-]+)\/(events|complete)$/.exec(path)
    const remoteJob = /^\/api\/nodes\/jobs\/([^/]+)$/.exec(path)
    const acceptsGet = remoteJob || task || get.includes(path)
    const acceptsPost = run || roleRun || decide || beat || action || report ||
      ['/api/main-agent/runtime', '/api/main-agent/runtime/detect', '/api/reflector/run', '/api/nodes/jobs', '/api/vault/compile', '/api/nodes/register', '/api/main-agent/prompt'].includes(path)
    if (!acceptsGet && !acceptsPost) throw new HttpError(404, 'Unknown route')
    if (!(req.method === 'GET' && acceptsGet || req.method === 'POST' && acceptsPost)) {
      const allow = [acceptsGet && 'GET', acceptsPost && 'POST'].filter(Boolean).join(', ')
      res.setHeader('Allow', allow)
      throw new HttpError(405, 'Expected ' + allow)
    }
    if (!path.startsWith('/api/events')) z.strictObject({}).parse(queries)
    const input = req.method === 'POST' ? await body(req, path === '/api/reflector/run' || path === '/api/main-agent/runtime/detect') : undefined
    if (path === '/api/reflector/reports') return json(res, this.reflector.listReports())
    if (path === '/api/reflector/run') {
      const reflection = await this.reflector.reflect(ReflectorScanOptionsSchema.parse(input))
      this.events.notify()
      return json(res, reflection, reflection.error ? 422 : 200)
    }
    if (remoteJob && req.method === 'GET') return json(res, this.remoteJobs.get(pathId(remoteJob)))
    if (task) {
      const row = this.board.tasks.getById(pathId(task))
      if (!row) throw new HttpError(404, 'Unknown task')
      return json(res, { task: row, runs: this.board.runs.listByTask(row.id), artifacts: this.board.artifacts.listByTask(row.id) })
    }
    if (roleRun) {
      const data = goal.parse(input)
      return json(res, this.dispatchRole(pathId(roleRun), data), 202)
    }
    if (run) return json(res, this.dispatch(pathId(run), goal.parse(input)), 202)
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
    if (beat || action || report || path === '/api/nodes/register') this.remoteJobs.expire()
    if (report) return json(res, this.remoteJobs.report(pathId(report), report[2]!, report[3]!, input))
    if (action) {
      z.strictObject({}).parse(input)
      const id = pathId(action)
      if (action[2] === 'jobs/claim') return json(res, this.remoteJobs.claim(id))
      if (id === 'local') throw new HttpError(409, 'Local node is managed by daemon')
      if (!this.nodes.unregister(id)) throw new HttpError(404, 'Unknown node')
      this.remoteJobs.offline(id)
      return json(res, { ok: true })
    }
    if (path === '/api/nodes/jobs') return json(res, this.remoteJobs.enqueue(input), 202)
    if (beat) {
      const id = pathId(beat)
      const data = heartbeat.parse(input)
      if (!this.nodes.list().some(n => n.id === id)) throw new HttpError(404, 'Unknown node')
      if (data.activeJobIds) this.remoteJobs.reconcile(id, data.activeJobIds)
      return json(res, this.nodes.heartbeat(id, data))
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
        return json(res, path === '/api/nodes' ? nodes : { status: 'ok', pid: process.pid, mode: this.config.mode,
          port: (this.server.address() as AddressInfo).port, uptimeMs: Date.now() - this.startedAt,
          nodes: nodes.map(({ detectedPresets, ...node }) => node), scheduler: stats,
          pendingApprovals: this.board.approvals.listPending().length + this.toolApprovals.size })
      }
      case '/api/tasks': return json(res, this.board.tasks.list())
      case '/api/approvals': return json(res, [...this.board.approvals.listPending(), ...[...this.toolApprovals.values()].map(item => item.row)])
      case '/api/nodes/register': return json(res, this.nodes.register(registration.parse(input)))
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
  private dispatchRole(id: string, data: z.output<typeof goal>) {
    const role = this.vault.roles.get(id)
    if (!role) throw new HttpError(404, 'Unknown role')
    if (role.kind !== 'specialist') throw new HttpError(400, 'Expected specialist role')
    const bookId = /^[a-zA-Z0-9_-]+$/.test(role.id) ? 'role-' + role.id : 'encoded-role-' + Buffer.from(role.id).toString('base64url')
    const book = validatePlaybook({ id: bookId, name: role.name, initial_stage: 'run',
      stages: [{ kind: 'role', id: 'run', role_id: role.id, transitions: { ready_for_next: 'completed' } }] })
    return this.dispatch(book.id, data, book)
  }
  private async chatRoute(req: IncomingMessage, res: ServerResponse, match: RegExpExecArray, queries: Record<string, string>) {
    const repo = this.board.chatSessions
    const action = match[2]
    const method = req.method
    const field = nonempty.trim().min(1)
    const input = method === 'POST' || method === 'PATCH' ? await body(req, true) : undefined
    if (!match[1]) {
      if (method === 'GET') {
        const { includeArchived } = z.strictObject({ includeArchived: z.enum(['true', 'false']).optional() }).parse(queries)
        return json(res, repo.list({ includeArchived: includeArchived === 'true' }).map(({ queued_prompts_json, ...session }) =>
          ({ ...session, queued_count: JSON.parse(queued_prompts_json).length })))
      }
      if (method !== 'POST') throw new HttpError(405, 'Expected GET or POST')
      const { herdr, ...data } = z.strictObject({ title: field.optional(), cwd: nonempty.optional(), roleId: field.optional(), herdr: z.boolean().optional(),
        driver: z.enum(['pi', 'acp']).optional(), cliPreset: CliPresetSchema.optional() }).parse(input)
      if (data.cliPreset && !this.detectedPresets.some(item => item.preset === data.cliPreset)) throw new HttpError(400, 'Unknown preset')
      if (herdr) {
        if (!data.cliPreset || !this.vault.acps?.providers[data.cliPreset]?.fallback) throw new HttpError(400, 'Expected a registered CLI fallback')
        const detected = detectHerdrCli(this.options.env)
        if (!detected.available) throw new HttpError(503, detected.reason!)
      }
      try { return json(res, this.chats.createSession({ ...data, id: herdr ? 'hc-' + generateId() : undefined }), 201) }
      catch (error) {
        if (error instanceof Error && (['Unknown role', 'Invalid cwd', 'Invalid engine'].includes(error.message) ||
          ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ERR_INVALID_ARG_VALUE'].includes(String((error as NodeJS.ErrnoException).code))))
          throw new HttpError(400, 'Invalid role, engine or inaccessible cwd')
        throw error
      }
    }
    const id = pathId(match)
    const session = repo.getById(id)
    if (!session) throw new HttpError(404, 'Unknown session')
    if (!action && method === 'GET') {
      const state = this.chats.state(id)
      return json(res, { session, models: state?.models, modes: state?.modes, attachCommand: this.chats.attachCommand(id),
        queuedPrompts: repo.queue(id), messages: repo.listMessages(id) })
    }
    if (!action && method === 'PATCH') {
      const data = z.strictObject({ title: field.optional(), archived: z.boolean().optional() }).parse(input)
      if (data.archived && this.chats.isRunning(id)) throw new HttpError(409, 'Stop the session first')
      return json(res, repo.update(id, data))
    }
    if (!action && method === 'DELETE') { await this.chats.remove(id); return json(res, { ok: true }) }
    if (method !== 'POST' || !action) throw new HttpError(405, 'Unsupported method')
    if (action === 'read') {
      z.strictObject({}).parse(input)
      return json(res, this.chats.markRead(id))
    }
    if (action === 'queue') {
      const { promptId } = z.strictObject({ promptId: field }).parse(input)
      this.chats.clearQueue(id, promptId)
      return json(res, { queuedPrompts: repo.queue(id) })
    }
    if (action === 'cancel') {
      const { clearQueue } = z.strictObject({ clearQueue: z.boolean().optional() }).parse(input)
      this.chats.cancel(id, clearQueue)
      return json(res, { ok: true })
    }
    if (action === 'config') {
      const data = z.strictObject({ modelId: field.optional(), modeId: field.optional() }).refine(value => value.modelId || value.modeId).parse(input)
      if (session.driver !== 'acp' || this.chats.isRunning(id)) throw new HttpError(409, 'No idle ACP session')
      return json(res, await this.chats.configure(id, data))
    }
    const mention = (value?: string) => {
      const parsed = /^@(\S+)\s+([\s\S]+)/.exec(value ?? '')
      if (parsed && this.vault.roles.get(parsed[1]!)?.kind === 'specialist') return { roleId: parsed[1], goalOverride: parsed[2] }
    }
    if (action === 'promote') {
      const data = z.strictObject({ title: field.optional(), playbookId: field.optional(), goalOverride: field.optional() }).parse(input)
      const last = repo.listMessages(id, { limit: 10 }).findLast(item => item.role === 'user')
      return json(res, await this.chats.promoteSessionToTask(id, { ...data, ...mention(data.goalOverride ?? last?.content_md) }), 202)
    }
    const { text, mode, dispatch } = z.strictObject({ text: field, mode: PromptDeliveryModeSchema.optional(), dispatch: z.boolean().optional() }).parse(input)
    if (session.archived || this.switching) throw new HttpError(409, 'Session archived or switching')
    const target = mention(text)
    if (dispatch && target) return json(res, await this.chats.promoteSessionToTask(id, target), 202)
    const result = await this.chats.submitPrompt(id, text, { mode })
    return json(res, result, 'status' in result ? 202 : 200)
  }
  private ensureIdle() {
    if (this.switching || this.chats.isRunning() || this.toolApprovals.size || this.agent?.isRunning?.() || this.board.approvals.listPending().length)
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

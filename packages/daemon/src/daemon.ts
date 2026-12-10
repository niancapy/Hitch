import { createHash, timingSafeEqual } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { ACP_PRESET_PRIORITY, AcpDetectRequestSchema, type DetectedAcpPreset, ProviderApiSchema, MainAgentRuntimeResponseSchema, MainAgentRuntimeSwitchRequestSchema, type MainAgentRuntime, generateId, type Approval } from '@hitch/shared'
import { compileRole, loadVault, validateVault } from '@hitch/core-assets'
import { createBlackboard, startBlackboardMcpServer, type Blackboard } from '@hitch/core-blackboard'
import { loadPlaybooks, Orchestrator, Reflector, ReflectorScanOptionsSchema, type ReflectorAnalyzer, validatePlaybook, type OrchestratorOptions } from '@hitch/core-orchestrator'
import { MainAgent, type MainAgentOptions, type MainToolApprovalHandler, type SquadApprovalController } from '@hitch/main-agent'
import { detectAcpPresets, pickPreferredAcpPreset } from '@hitch/core-drivers'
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
  private scheduler
  private events
  private mcp?: Awaited<ReturnType<typeof startBlackboardMcpServer>>
  private engine!: Orchestrator
  private agent?: DaemonOptions['mainAgent']
  private detectedPresets: DetectedAcpPreset[] = []
  private autoConfigured = false
  private switching = false
  private prompting = false
  // Pi executes one tool at a time. A dispatch approval precedes creation of its task.
  private toolApproval?: { row: Omit<Approval, 'task_id'> & { task_id: string | null }
    finish(status: 'approved' | 'rejected' | 'expired', note?: string, via?: string): void }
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
      blackboardMcp: this.mcp, snapshotsDir: join(this.config.runtimeDir, 'snapshots') })
    this.refreshDetection()
    this.agent = this.options.mainAgent ?? this.startupAgent()
    this.server.listen(this.config.port, host)
    await once(this.server, 'listening')
    this.leaseTimer = setInterval(() => this.remoteJobs.expire(), this.config.nodeHeartbeatTimeoutMs)
    this.startedAt = Date.now()
    const { address, port, family } = this.server.address() as AddressInfo
    return { host, port, url: 'http://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + port }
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
    this.detectedPresets = detectAcpPresets(this.options.env).map(item => ({ ...item,
      command: this.redact(item.command), resolvedPath: item.resolvedPath && this.redact(item.resolvedPath),
      reason: item.reason && this.redact(item.reason), args: item.args.map((arg, i) =>
        /(?:api[-_]?key|token|password|secret|authorization)$/i.test(item.args[i - 1] ?? '') ? '[REDACTED]' : this.redact(arg)) }))
  }
  private makeAgent(runtime: MainAgentRuntime) {
    const { model, provider, streamFn, getApiKey, secretProvider, driverFactory, env } = this.options
    if (runtime.driver === 'pi' && !runtime.provider) {
      const profile = this.vault.roles.get('main')?.runtime.model_profile
      if ((!model && !provider) || (runtime.modelProfile && runtime.modelProfile !== profile)) throw new HttpError(400, 'Unknown Pi model profile')
      runtime = { ...runtime, provider }
    }
    return new MainAgent({ vault: this.vault, vaultDir: this.config.vaultDir, repoRoot: this.config.repoRoot, board: this.board,
      model, streamFn, getApiKey, runtime, secretProvider, driverFactory, env: runtime.driver === 'pi' ? {} : env,
      dispatcher: { dispatchPlaybook: async p => this.dispatch(p.playbookId,
        { title: p.title, goal_md: p.goalMd, created_by: p.createdBy ?? 'main-agent' }) },
      toolApprovalHandler: { requestApproval: this.requestToolApproval.bind(this) },
      approvalController: { listPending: () => this.board.approvals.listPending(), decide: this.decide.bind(this) } })
  }
  private runtimeInfo() {
    return MainAgentRuntimeResponseSchema.parse({ available: !!this.agent, running: this.prompting || !!this.toolApproval || !!this.agent?.isRunning?.(),
      runtime: this.agent?.getRuntimeInfo?.() ?? null, compiledConfigHash: this.agent?.getCompiledConfigHash?.() ?? null,
      presets: ACP_PRESET_PRIORITY, detectedPresets: this.detectedPresets, autoConfigured: this.autoConfigured,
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
  private requestToolApproval({ taskId, actionSummary, payload }: Parameters<MainToolApprovalHandler['requestApproval']>[0])
    : ReturnType<MainToolApprovalHandler['requestApproval']> {
    this.stop.signal.throwIfAborted()
    const id = generateId()
    const row = { id, task_id: taskId ?? null, run_id: null, source: 'main_agent_tool' as const,
      action_summary: actionSummary, payload_json: JSON.stringify(payload), status: 'pending' as const,
      created_at: Date.now(), decided_at: null, decision_note: null, decided_via: null }
    this.board.events.append({ task_id: row.task_id, event_type: 'approval_requested',
      payload_json: JSON.stringify({ approval_id: id, source: row.source, action_summary: actionSummary }) })
    return new Promise(resolve => {
      this.toolApproval = { row, finish: (status, note, via) => {
        this.board.events.append({ task_id: row.task_id, event_type: 'approval_decided',
          payload_json: JSON.stringify({ approval_id: id, status, decision_note: note, decided_via: via }) })
        this.toolApproval = undefined
        resolve({ status, decisionNote: note })
        this.events.notify()
      } }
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
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      if (req.method === 'OPTIONS' && path !== '/api') { res.writeHead(204).end(); return }
    }
    const token = this.config.authToken
    if (token && path !== '/health' && !timingSafeEqual(digest(req.headers.authorization ?? ''), digest('Bearer ' + token))) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      throw new HttpError(401, 'Bearer authentication required')
    }
    const queries = Object.fromEntries(new URL(req.url!, 'http://localhost').searchParams)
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
      const role = this.vault.roles.get(pathId(roleRun))
      if (!role) throw new HttpError(404, 'Unknown role')
      if (role.kind !== 'specialist') throw new HttpError(400, 'Expected specialist role')
      const bookId = /^[a-zA-Z0-9_-]+$/.test(role.id) ? 'role-' + role.id :
        'encoded-role-' + Buffer.from(role.id).toString('base64url')
      const book = validatePlaybook({ id: bookId, name: role.name, initial_stage: 'run',
        stages: [{ kind: 'role', id: 'run', role_id: role.id, transitions: { ready_for_next: 'completed' } }] })
      return json(res, this.dispatch(book.id, data, book), 202)
    }
    if (run) return json(res, this.dispatch(pathId(run), goal.parse(input)), 202)
    if (decide) {
      const d = decision.parse(input)
      const id = pathId(decide)
      if (this.toolApproval?.row.id === id) {
        const { row, finish } = this.toolApproval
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
        this.nodes.heartbeat('local', { activeRuns: stats.active })
        const nodes = this.nodes.list()
        return json(res, path === '/api/nodes' ? nodes : { status: 'ok', pid: process.pid, mode: this.config.mode,
          port: (this.server.address() as AddressInfo).port, uptimeMs: Date.now() - this.startedAt,
          nodes, scheduler: stats, pendingApprovals: this.board.approvals.listPending().length + Number(!!this.toolApproval) })
      }
      case '/api/tasks': return json(res, this.board.tasks.list())
      case '/api/approvals': return json(res, [...this.board.approvals.listPending(), ...(this.toolApproval ? [this.toolApproval.row] : [])])
      case '/api/nodes/register': return json(res, this.nodes.register(registration.parse(input)))
      case '/api/events': {
        const q = cursor.extend({ limit: seq.pipe(z.int().positive()).optional() }).parse(queries)
        return json(res, this.events.listAfterSeq({ ...q, afterSeq: q.afterSeq ?? 0 }))
      }
      case '/api/events/stream': return this.events.handleSse(req, res, cursor.parse(queries))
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
        const { text } = z.strictObject({ text: nonempty }).parse(input)
        if (!this.agent) throw new HttpError(503, 'Main agent unavailable')
        if (this.switching || this.prompting || this.toolApproval) throw new HttpError(409, 'A prompt is already running')
        this.prompting = true
        try { json(res, await this.agent.prompt(text, { signal: this.stop.signal })) }
        catch (error) {
          if (error instanceof Error && error.message === 'A prompt is already running') throw new HttpError(409, error.message)
          if (this.agent.getRuntimeInfo?.().driver === 'acp') {
            const detail = this.diagnostic(error)
            if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || detail.startsWith('ENOENT: executable not found:'))
              throw new HttpError(503, detail + '. Install the CLI or switch the main agent preset.')
            throw new HttpError(/timed? ?out/i.test(detail) ? 504 : 502, 'Main agent driver failed: ' + detail)
          }
          throw error
        } finally { this.expireToolApproval(); this.prompting = false; this.events.notify() }
      }
    }
  }
  private ensureIdle() {
    if (this.switching || this.prompting || this.toolApproval || this.agent?.isRunning?.() || this.board.approvals.listPending().length)
      throw new HttpError(409, 'Main agent is busy')
  }
  private async switchRuntime(runtime: MainAgentRuntime, autoConfigured: boolean) {
    let next: MainAgent
    try { next = this.makeAgent(runtime) }
    catch (error) {
      if (error instanceof Error && error.message === 'Missing configured model key') throw new HttpError(400, error.message)
      throw error
    }
    saveRuntime(this.config.runtimeDir, runtime)
    const previous = this.agent
    this.agent = next
    this.autoConfigured = autoConfigured
    this.switching = true
    try { this.recordRuntime(next); await previous?.close?.() }
    finally { this.switching = false }
  }
  private expireToolApproval() { this.toolApproval?.finish('expired') }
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
    this.stop.abort()
    this.expireToolApproval()
    const closed = this.server.listening ? new Promise<void>((ok, fail) => this.server.close(e => e ? fail(e) : ok())) : undefined
    this.events.close()
    this.server.closeAllConnections()
    try { await Promise.all([closed, this.scheduler.shutdown(), Promise.allSettled(this.requests)])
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

import { createHash, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { z } from 'zod'
import { loadVault } from '@hitch/core-assets'
import { createBlackboard, startBlackboardMcpServer, type Blackboard } from '@hitch/core-blackboard'
import { loadPlaybooks, Orchestrator, validatePlaybook, type OrchestratorOptions } from '@hitch/core-orchestrator'
import { MainAgent, type MainAgentOptions, type SquadApprovalController } from '@hitch/main-agent'
import { DaemonConfigSchema } from './config.js'
import { EventStreamHub, seq } from './event-stream.js'
import { NodeRegistry, heartbeat, registration } from './node-registry.js'
import { TaskScheduler } from './scheduler.js'

export interface DaemonOptions extends Partial<Pick<OrchestratorOptions,
  'vault' | 'worktreeManager' | 'driverFactory' | 'secretProvider' | 'repoRulesMd'>>,
  Partial<Pick<MainAgentOptions, 'model' | 'streamFn' | 'getApiKey'>> {
  config: z.input<typeof DaemonConfigSchema>
  board?: Blackboard
  playbooks?: ReturnType<typeof loadPlaybooks>
  mainAgent?: Pick<MainAgent, 'prompt'>
}
class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const nonempty = z.string().min(1)
const goal = z.strictObject({ title: nonempty, goal_md: nonempty, created_by: nonempty.optional() })
const cursor = z.strictObject({ afterSeq: seq.optional(), taskId: nonempty.optional() })
const decision = z.strictObject({ status: z.enum(['approved', 'rejected']), decision_note: z.string().optional(),
  decided_via: nonempty.optional() })
const digest = (s: string) => createHash('sha256').update(s).digest()

async function body(req: IncomingMessage) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1024 * 1024) { req.resume(); throw new HttpError(413, 'Request body exceeds 1 MiB') }
    chunks.push(chunk)
  }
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
  private scheduler
  private events
  private mcp?: Awaited<ReturnType<typeof startBlackboardMcpServer>>
  private engine!: Orchestrator
  private agent?: DaemonOptions['mainAgent']
  private stop = new AbortController()
  private requests = new Set<Promise<void>>()
  private server = createServer((req, res) => {
    const done = this.route(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : error instanceof z.ZodError ? 400 : 500
      json(res, { error: status === 500 ? 'Internal server error' : String(error) }, status)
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
    this.books = options.playbooks ?? loadPlaybooks(this.config.playbooksDir)
    for (const book of this.books.values()) validatePlaybook(book, this.vault)
    this.board = options.board ?? createBlackboard(join(this.config.runtimeDir, 'blackboard.sqlite'))
    this.scheduler = new TaskScheduler(this.config.maxConcurrentPlaybooks)
    this.nodes = new NodeRegistry(this.config.nodeHeartbeatTimeoutMs)
    this.nodes.register({ id: 'local', tags: ['primary-hub', 'mac-local'], maxConcurrency: this.config.maxConcurrentPlaybooks })
    this.events = new EventStreamHub(this.board.events)
  }

  start() {
    if (this.stop.signal.aborted) throw new Error('Daemon closed')
    return this.starting ??= this.listen().catch(async error => {
      await this.release()
      throw error
    })
  }
  private async listen() {
    const { host, repoRoot, vaultDir } = this.config
    this.mcp = await startBlackboardMcpServer(this.board)
    this.engine = new Orchestrator({ ...this.options, vault: this.vault, board: this.board, repoRoot,
      blackboardMcp: this.mcp, snapshotsDir: join(this.config.runtimeDir, 'snapshots') })
    const { model, streamFn, getApiKey } = this.options
    this.agent = this.options.mainAgent ?? (model && new MainAgent({ vault: this.vault, vaultDir, board: this.board,
      model, streamFn, getApiKey, secretProvider: this.options.secretProvider,
      dispatcher: { dispatchPlaybook: async p => this.dispatch(p.playbookId,
        { title: p.title, goal_md: p.goalMd, created_by: p.createdBy ?? 'main-agent' }) },
      approvalController: { listPending: () => this.board.approvals.listPending(), decide: this.decide.bind(this) } }))
    this.server.listen(this.config.port, host)
    await once(this.server, 'listening')
    this.startedAt = Date.now()
    const { address, port, family } = this.server.address() as AddressInfo
    return { host, port, url: 'http://' + (family === 'IPv6' ? '[' + address + ']' : address) + ':' + port }
  }
  private dispatch(id: string, data: z.output<typeof goal>) {
    this.stop.signal.throwIfAborted()
    const book = this.books.get(id)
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
  private decide(id: string, input: Parameters<SquadApprovalController['decide']>[1]) {
    const approval = this.board.approvals.getById(id)
    if (!approval) throw new HttpError(404, 'Unknown approval')
    if (approval.status !== 'pending') throw new HttpError(409, 'Approval already decided')
    const result = this.engine.approvalGate.resolveApproval(id, input)
    this.events.notify()
    return result
  }
  private async route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url!, 'http://localhost')
    const path = url.pathname
    const token = this.config.authToken
    if (token && path !== '/health' && !timingSafeEqual(digest(req.headers.authorization ?? ''), digest('Bearer ' + token))) {
      res.setHeader('WWW-Authenticate', 'Bearer')
      throw new HttpError(401, 'Bearer authentication required')
    }
    const queries = Object.fromEntries(url.searchParams)
    const get = ['/health', '/api/tasks', '/api/approvals', '/api/events', '/api/events/stream', '/api/nodes']
    const task = /^\/api\/tasks\/([^/]+)$/.exec(path)
    const run = /^\/api\/playbooks\/([^/]+)\/run$/.exec(path)
    const decide = /^\/api\/approvals\/([^/]+)\/decide$/.exec(path)
    const beat = /^\/api\/nodes\/([^/]+)\/heartbeat$/.exec(path)
    const method = task || get.includes(path) ? 'GET' :
      run || decide || beat || ['/api/nodes/register', '/api/main-agent/prompt'].includes(path) ? 'POST' : undefined
    if (!method) throw new HttpError(404, 'Unknown route')
    if (req.method !== method) { res.setHeader('Allow', method); throw new HttpError(405, 'Expected ' + method) }
    if (!path.startsWith('/api/events')) z.strictObject({}).parse(queries)
    const input = method === 'POST' ? await body(req) : undefined
    if (task) {
      const row = this.board.tasks.getById(task[1]!)
      if (!row) throw new HttpError(404, 'Unknown task')
      return json(res, { task: row, runs: this.board.runs.listByTask(row.id), artifacts: this.board.artifacts.listByTask(row.id) })
    }
    if (run) return json(res, this.dispatch(run[1]!, goal.parse(input)), 202)
    if (decide) {
      const d = decision.parse(input)
      return json(res, this.decide(decide[1]!, { status: d.status, decisionNote: d.decision_note, decidedVia: d.decided_via }))
    }
    if (beat) {
      const data = heartbeat.parse(input)
      if (!this.nodes.list().some(n => n.id === beat[1])) throw new HttpError(404, 'Unknown node')
      return json(res, this.nodes.heartbeat(beat[1]!, data))
    }
    switch (path) {
      case '/health':
      case '/api/nodes': {
        const stats = this.scheduler.getStats()
        this.nodes.heartbeat('local', { activeRuns: stats.active })
        const nodes = this.nodes.list()
        return json(res, path === '/api/nodes' ? nodes : { status: 'ok', mode: this.config.mode,
          port: (this.server.address() as AddressInfo).port, uptimeMs: Date.now() - this.startedAt,
          nodes, scheduler: stats, pendingApprovals: this.board.approvals.listPending().length })
      }
      case '/api/tasks': return json(res, this.board.tasks.list())
      case '/api/approvals': return json(res, this.board.approvals.listPending())
      case '/api/nodes/register': return json(res, this.nodes.register(registration.parse(input)))
      case '/api/events': {
        const q = cursor.extend({ limit: seq.pipe(z.int().positive()).optional() }).parse(queries)
        return json(res, this.events.listAfterSeq({ ...q, afterSeq: q.afterSeq ?? 0 }))
      }
      case '/api/events/stream': return this.events.handleSse(req, res, cursor.parse(queries))
      case '/api/main-agent/prompt': {
        const { text } = z.strictObject({ text: nonempty }).parse(input)
        if (!this.agent) throw new HttpError(503, 'Main agent unavailable')
        try { json(res, await this.agent.prompt(text, { signal: this.stop.signal })) }
        catch (error) {
          if (error instanceof Error && error.message === 'A prompt is already running') throw new HttpError(409, error.message)
          throw error
        } finally { this.events.notify() }
      }
    }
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
    this.stop.abort()
    const closed = this.server.listening ? new Promise<void>((ok, fail) => this.server.close(e => e ? fail(e) : ok())) : undefined
    this.events.close()
    this.server.closeAllConnections()
    try { await Promise.all([closed, this.scheduler.shutdown(), Promise.allSettled(this.requests)]) }
    finally { try { await this.mcp?.close() } finally { this.board.close() } }
  }
}
export function createDaemon(options: DaemonOptions) { return new HitchDaemon(options) }

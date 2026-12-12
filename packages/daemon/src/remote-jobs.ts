import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { compileRole, writeConfigSnapshot, type Vault } from '@hitch/core-assets'
import type { Blackboard, startBlackboardMcpServer } from '@hitch/core-blackboard'
import { ArtifactKindSchema, generateId, RoleSchema } from '@hitch/shared'
import { z } from 'zod'
import type { TaskScheduler } from './scheduler.js'
import type { NodeRegistry } from './node-registry.js'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
const text = z.string().min(1)
const enqueue = z.strictObject({ taskId: text.optional(), title: text.optional(), goal_md: text.optional(),
  created_by: text.optional(), roleId: text, nodeSelector: RoleSchema.shape.runtime.shape.node_selector.optional(),
  prompt: text.optional(), verifyAfter: z.boolean().optional(), timeoutSec: z.int().positive().optional(),
  maxTurns: z.int().positive().optional(), maxCostUsd: z.number().nonnegative().optional(),
}).refine(v => v.taskId || v.goal_md, 'Expected taskId or goal_md')
const event = z.strictObject({ type: z.enum(['status', 'log', 'driver_update', 'driver_output', 'cost_warning']), payload: z.json() })
const result = z.strictObject({ status: z.enum(['succeeded', 'failed', 'aborted']), outcome: text.optional(),
  summary: z.string().optional(), errorSummary: z.string().optional(), costUsd: z.number().nonnegative().optional(),
  artifacts: z.array(z.strictObject({ kind: ArtifactKindSchema, title: text, content_md: z.string() })).optional(),
  diffSummary: z.string().optional() })
type Job = z.output<typeof enqueue> & { jobId: string; taskId: string; goal_md: string; queuedAt: number;
  lease?: { nodeId: string; runId: string; token?: string }; published: number }

export class RemoteJobs {
  mcp?: Awaited<ReturnType<typeof startBlackboardMcpServer>>
  private jobs = new Map<string, Job>()
  constructor(private board: Blackboard, private vault: Vault, private nodes: NodeRegistry,
    private runtimeDir: string, private notify: () => void, private scheduler: TaskScheduler, private repoRulesMd?: string) {}

  enqueue(input: unknown) {
    const data = enqueue.parse(input)
    const role = this.vault.roles.get(data.roleId)
    if (!role) throw new HttpError(404, 'Unknown role')
    if (role.kind !== 'specialist') throw new HttpError(400, 'Expected specialist role')
    const task = data.taskId ? this.board.tasks.getById(data.taskId) : this.board.tasks.create({
      title: data.title ?? data.goal_md!, goal_md: data.goal_md!, created_by: data.created_by ?? 'api' })
    if (!task) throw new HttpError(404, 'Unknown task')
    if (task.status !== 'queued' || task.playbook_id !== null || this.scheduler.has(task.id) || [...this.jobs.values()].some(j => j.taskId === task.id))
      throw new HttpError(409, 'Task already scheduled')
    const jobId = generateId()
    const job = { ...data, jobId, taskId: task.id, goal_md: task.goal_md, published: 0, queuedAt: Date.now(),
      nodeSelector: data.nodeSelector ?? role.runtime.node_selector }
    // ArtifactRepo mirrors into a daemon-local directory for each remote task.
    const mirror = task.worktree_path ?? join(this.runtimeDir, 'remote-tasks', task.id)
    mkdirSync(mirror, { recursive: true })
    this.board.tasks.update(task.id, { worktree_path: mirror, assigned_role_id: role.id })
    this.jobs.set(jobId, job)
    this.board.events.append({ task_id: task.id, event_type: 'remote_queued', payload_json: JSON.stringify({ jobId, dispatch: { ...data, nodeSelector: job.nodeSelector } }) })
    this.notify()
    return { jobId, taskId: task.id }
  }

  claim(id: string) {
    const nodes = this.nodes.list()
    const self = nodes.find(n => n.id === id)
    if (!self) throw new HttpError(404, 'Unknown node')
    const pending = [...this.jobs.values()]
    const available = nodes.filter(node => node.id !== 'local' && node.status === 'online' &&
      Math.max(node.activeRuns, pending.filter(j => j.lease?.nodeId === node.id).length) < node.maxConcurrency)
    if (!available.includes(self)) return { job: null }
    const job = pending.find(j => {
      if (j.lease) return false
      const selector = j.nodeSelector!
      const preferred = available.filter(node => selector.preferred_tags.every(t => node.tags.includes(t)))
      return preferred.includes(self) || (!preferred.length && selector.fallback_any && !this.waiting(j, nodes))
    })
    if (!job) return { job: null }
    const role = this.vault.roles.get(job.roleId)!
    const preview = compileRole(this.vault, { roleId: role.id, repoRulesMd: this.repoRulesMd })
    writeConfigSnapshot(join(this.runtimeDir, 'snapshots'), preview)
    const run = this.board.runs.start({ task_id: job.taskId, node_id: id, role_id: role.id,
      driver_type: role.runtime.driver, cli_preset: role.runtime.cli_preset, compiled_config_hash: preview.compiledConfigHash })
    const token = this.mcp!.issueToken({ taskId: job.taskId, runId: run.id, roleId: role.id })
    job.lease = { nodeId: id, runId: run.id, token }
    this.board.tasks.updateStatus(job.taskId, 'running')
    this.board.events.append({ task_id: job.taskId, run_id: run.id, event_type: 'remote_claimed', payload_json: JSON.stringify({ id }) })
    this.notify()
    return { job: { jobId: job.jobId, taskId: job.taskId, roleId: role.id, goal_md: job.goal_md,
      blackboard: { port: this.mcp!.port, token }, prompt: job.prompt, verifyAfter: job.verifyAfter, timeoutSec: job.timeoutSec,
      maxCostUsd: job.maxCostUsd, maxTurns: job.maxTurns, compiledConfigHash: preview.compiledConfigHash } }
  }

  report(nodeId: string, jobId: string, operation: string, input: unknown) {
    if (!this.nodes.list().some(n => n.id === nodeId)) throw new HttpError(404, 'Unknown node')
    const job = this.jobs.get(jobId)
    if (!job) this.get(jobId) // Distinguish a completed job from an unknown ID.
    if (!job?.lease) throw new HttpError(409, 'Job has no active lease')
    if (job.lease.nodeId !== nodeId) throw new HttpError(403, 'Lease belongs to another node')
    if (operation === 'complete') this.finish(job, result.parse(input))
    else {
      const items = z.union([event, z.array(event).nonempty()]).parse(input)
      for (const item of Array.isArray(items) ? items : [items]) this.board.events.append({
        task_id: job.taskId, run_id: job.lease.runId, event_type: item.type, payload_json: JSON.stringify(item.payload) })
      this.notify()
    }
    return { ok: true }
  }

  private finish(job: Job, data: z.output<typeof result>) {
    const runId = job.lease!.runId
    const artifacts = [...data.artifacts ?? []]
    if (data.diffSummary !== undefined) artifacts.push({ kind: 'diff_summary', title: 'Diff', content_md: data.diffSummary })
    for (const artifact of artifacts.slice(job.published)) {
      this.board.artifacts.write({ ...artifact, task_id: job.taskId, run_id: runId, created_by_role: job.roleId })
      job.published++
    }
    this.board.runs.finish(runId, { status: data.status, error_summary: data.errorSummary, cost_usd: data.costUsd ?? null })
    this.recordCompletion(job, runId, data)
    if (job.lease!.token) this.mcp!.revokeToken(job.lease!.token)
    this.jobs.delete(job.jobId)
    this.notify()
  }

  private recordCompletion(job: Job, runId: string, data: z.output<typeof result>, taskFinished = false) {
    if (!taskFinished) this.board.tasks.updateStatus(job.taskId,
      data.status === 'succeeded' ? 'completed' : data.status === 'aborted' ? 'cancelled' : 'failed')
    this.board.events.append({ task_id: job.taskId, run_id: runId, event_type: 'remote_completed',
      payload_json: JSON.stringify({ jobId: job.jobId, status: data.status, outcome: data.outcome, summary: data.summary, errorSummary: data.errorSummary, costUsd: data.costUsd }) })
  }

  private *history() {
    let afterSeq = 0
    for (;;) {
      const page = this.board.events.listAfterSeq({ afterSeq })
      yield* page
      if (page.length < 200) return
      afterSeq = page[page.length - 1]!.seq
    }
  }

  get(jobId: string) {
    const job = this.jobs.get(jobId)
    if (job) return { jobId, taskId: job.taskId, status: job.lease ? 'running' : 'queued' }
    let taskId: string | null = null
    for (const row of this.history()) {
      if (row.event_type === 'remote_queued' && JSON.parse(row.payload_json).jobId === jobId) taskId = row.task_id
      if (taskId && row.task_id === taskId && row.event_type === 'remote_completed')
        return { ...result.extend({ jobId: text.optional() }).parse(JSON.parse(row.payload_json)), jobId, taskId }
    }
    throw new HttpError(404, 'Unknown job')
  }

  recover() {
    const pending = new Map<string, { jobId: string; dispatch?: z.output<typeof enqueue>; runId?: string }>()
    const queued = z.object({ jobId: text, dispatch: enqueue.optional() })
    for (const row of this.history()) {
      if (row.event_type === 'remote_queued') pending.set(row.task_id!, queued.parse(JSON.parse(row.payload_json)))
      if (row.event_type === 'remote_claimed') {
        const job = pending.get(row.task_id!)
        if (job) job.runId = row.run_id!
      }
      if (row.event_type === 'remote_completed') pending.delete(row.task_id!)
    }
    for (const [taskId, { jobId, dispatch, runId }] of pending) {
      const task = this.board.tasks.getById(taskId)!
      // A crash between runs.start() and remote_claimed can leave only the running row.
      const run = runId ? this.board.runs.getById(runId) :
        this.board.runs.listByTask(taskId).find(r => r.status === 'running')
      const job: Job = { ...dispatch, jobId, taskId, goal_md: task.goal_md, queuedAt: task.updated_at,
        roleId: task.assigned_role_id!, published: 0 }
      if (run && run.status !== 'running') {
        const status = result.shape.status.parse(run.status)
        const taskFinished = ['completed', 'cancelled', 'failed'].includes(task.status)
        this.recordCompletion(job, run.id, { status, costUsd: run.cost_usd ?? undefined,
          errorSummary: run.error_summary ?? undefined }, taskFinished)
      } else if (run) {
        job.lease = { nodeId: run.node_id, runId: run.id }
        this.finish(job, { status: 'failed', errorSummary: 'Daemon restarted before completion' })
      } else if (task.status === 'queued' && dispatch) {
        this.jobs.set(jobId, job)
      } else {
        const errorSummary = 'Remote dispatch unavailable after restart'
        this.board.tasks.updateStatus(taskId, 'failed')
        this.board.events.append({ task_id: taskId, event_type: 'remote_completed',
          payload_json: JSON.stringify({ jobId, status: 'failed', errorSummary }) })
      }
    }
  }

  shutdown() {
    for (const job of this.jobs.values()) if (job.lease)
      this.finish(job, { status: 'failed', errorSummary: 'Daemon shut down' })
  }

  reconcile(id: string, activeJobIds: string[]) {
    const active = new Set(activeJobIds)
    for (const job of this.jobs.values()) if (job.lease?.nodeId === id && !active.has(job.jobId))
      this.finish(job, { status: 'failed', errorSummary: 'Lease lost on worker' })
  }

  offline(id: string) {
    for (const job of this.jobs.values()) if (job.lease?.nodeId === id)
      this.finish(job, { status: 'failed', errorSummary: 'Node offline' })
  }
  private waiting(job: Job, nodes: ReturnType<NodeRegistry['list']>) {
    const tags = job.nodeSelector!.preferred_tags
    if (!tags.length) return false
    const matches = nodes.filter(node => node.id !== 'local' && tags.every(tag => node.tags.includes(tag)))
    return matches.some(node => node.status === 'offline' && Date.now() - Math.max(job.queuedAt, node.lastHeartbeat + this.nodes.heartbeatTimeoutMs) < this.nodes.heartbeatTimeoutMs)
  }
  expire() {
    const nodes = this.nodes.list()
    for (const node of nodes) if (node.status === 'offline') this.offline(node.id)
    for (const job of this.jobs.values()) {
      const selector = job.nodeSelector!
      if (job.lease || selector.fallback_any || !selector.preferred_tags.length || Date.now() - job.queuedAt < this.nodes.heartbeatTimeoutMs) continue
      if (nodes.some(node => node.id !== 'local' && node.status === 'online' && selector.preferred_tags.every(tag => node.tags.includes(tag))) || this.waiting(job, nodes)) continue
      this.board.tasks.updateStatus(job.taskId, 'failed')
      this.board.events.append({ task_id: job.taskId, event_type: 'remote_completed',
        payload_json: JSON.stringify({ jobId: job.jobId, status: 'failed', errorSummary: 'Preferred worker unavailable' }) })
      this.jobs.delete(job.jobId)
      this.notify()
    }
  }
}

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { compileRole, writeConfigSnapshot, type Vault } from '@hitch/core-assets'
import type { Blackboard, startBlackboardMcpServer } from '@hitch/core-blackboard'
import { ArtifactKindSchema, generateId, RoleSchema } from '@hitch/shared'
import { z } from 'zod'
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
const event = z.strictObject({ type: z.enum(['status', 'log', 'driver_update', 'driver_output']), payload: z.json() })
const result = z.strictObject({ status: z.enum(['succeeded', 'failed', 'aborted']), outcome: text.optional(),
  summary: z.string().optional(), errorSummary: z.string().optional(), costUsd: z.number().nonnegative().optional(),
  artifacts: z.array(z.strictObject({ kind: ArtifactKindSchema, title: text, content_md: z.string() })).optional(),
  diffSummary: z.string().optional() })
type Job = z.output<typeof enqueue> & { jobId: string; taskId: string; goal_md: string; done: boolean;
  lease?: { nodeId: string; runId: string; token: string }; published: number }

export class RemoteJobs {
  mcp?: Awaited<ReturnType<typeof startBlackboardMcpServer>>
  private jobs = new Map<string, Job>()
  constructor(private board: Blackboard, private vault: Vault, private nodes: NodeRegistry,
    private runtimeDir: string, private notify: () => void) {}

  enqueue(input: unknown) {
    const data = enqueue.parse(input)
    const role = this.vault.roles.get(data.roleId)
    if (!role) throw new HttpError(404, 'Unknown role')
    if (role.kind !== 'specialist') throw new HttpError(400, 'Expected specialist role')
    const task = data.taskId ? this.board.tasks.getById(data.taskId) : this.board.tasks.create({
      title: data.title ?? data.goal_md!, goal_md: data.goal_md!, created_by: data.created_by ?? 'api' })
    if (!task) throw new HttpError(404, 'Unknown task')
    if (task.status !== 'queued' || [...this.jobs.values()].some(j => j.taskId === task.id))
      throw new HttpError(409, 'Task already scheduled')
    const jobId = generateId()
    const job = { ...data, jobId, taskId: task.id, goal_md: task.goal_md, done: false, published: 0,
      nodeSelector: data.nodeSelector ?? role.runtime.node_selector }
    // ArtifactRepo mirrors into a daemon-local directory for each remote task.
    const mirror = task.worktree_path ?? join(this.runtimeDir, 'remote-tasks', task.id)
    mkdirSync(mirror, { recursive: true })
    this.board.tasks.update(task.id, { worktree_path: mirror, assigned_role_id: role.id })
    this.jobs.set(jobId, job)
    this.board.events.append({ task_id: task.id, event_type: 'remote_queued', payload_json: JSON.stringify({ jobId }) })
    this.notify()
    return { jobId, taskId: task.id }
  }

  claim(id: string) {
    const nodes = this.nodes.list()
    const self = nodes.find(n => n.id === id)
    if (!self) throw new HttpError(404, 'Unknown node')
    const pending = [...this.jobs.values()].filter(j => !j.done)
    const available = nodes.filter(node => node.id !== 'local' && node.status === 'online' &&
      Math.max(node.activeRuns, pending.filter(j => j.lease?.nodeId === node.id).length) < node.maxConcurrency)
    if (!available.includes(self)) return { job: null }
    const job = pending.find(j => {
      if (j.lease) return false
      const selector = j.nodeSelector!
      const preferred = available.filter(node => selector.preferred_tags.every(t => node.tags.includes(t)))
      return preferred.includes(self) || (!preferred.length && selector.fallback_any)
    })
    if (!job) return { job: null }
    const role = this.vault.roles.get(job.roleId)!
    const preview = compileRole(this.vault, { roleId: role.id })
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
    if (!job) throw new HttpError(404, 'Unknown job')
    if (!job.lease || job.done) throw new HttpError(409, 'Job has no active lease')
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
    this.board.runs.finish(runId, { status: data.status, error_summary: data.errorSummary, cost_usd: data.costUsd })
    this.board.tasks.updateStatus(job.taskId, data.status === 'succeeded' ? 'completed' : data.status === 'aborted' ? 'cancelled' : 'failed')
    this.board.events.append({ task_id: job.taskId, run_id: runId, event_type: 'remote_completed',
      payload_json: JSON.stringify({ status: data.status, outcome: data.outcome, summary: data.summary, errorSummary: data.errorSummary }) })
    this.mcp!.revokeToken(job.lease!.token)
    job.done = true
    this.notify()
  }

  offline(id: string) {
    for (const job of this.jobs.values()) if (!job.done && job.lease?.nodeId === id)
      this.finish(job, { status: 'failed', errorSummary: 'Node offline' })
  }
  expire() {
    for (const node of this.nodes.list()) if (node.status === 'offline') this.offline(node.id)
  }
}

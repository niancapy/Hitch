import { z } from 'zod'
import { ArtifactKindSchema } from '@hitch/shared'
import { detectAcpPresets, detectHerdrCli } from '@hitch/core-drivers'
import { loadVault } from '@hitch/core-assets'
import type { WorkerConfig } from './config.js'

const claimed = z.object({ job: z.object({
  jobId: z.string().min(1), taskId: z.string().min(1), roleId: z.string().min(1), goal_md: z.string(),
  blackboard: z.object({ port: z.int().min(1).max(65535), token: z.string().min(1) }),
  compiledConfigHash: z.string(), prompt: z.string().optional(), verifyAfter: z.boolean().optional(),
  timeoutSec: z.int().positive().optional(), maxTurns: z.int().positive().optional(), maxCostUsd: z.number().nonnegative().optional(),
}).nullable() })
export type Job = NonNullable<z.output<typeof claimed>['job']>
export interface Completion {
  status: 'succeeded' | 'failed' | 'aborted'
  errorSummary?: string
  diffSummary?: string
  artifacts?: { kind: z.infer<typeof ArtifactKindSchema>; title: string; content_md: string }[]
  costUsd?: number
}
const online = z.object({ id: z.string(), status: z.literal('online') })
const ack = z.object({ ok: z.literal(true) })
export class HttpFailure extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}
export class DaemonClient {
  private path: string
  constructor(private config: WorkerConfig) {
    this.path = '/api/nodes/' + encodeURIComponent(config.nodeId)
  }
  private async post<T>(path: string, input: unknown, schema: z.ZodType<T>, signal?: AbortSignal) {
    const deadline = AbortSignal.timeout(10000)
    const res = await fetch(new URL(path, this.config.daemonUrl), { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', ...(this.config.authToken && { Authorization: 'Bearer ' + this.config.authToken }) },
      body: JSON.stringify(input), signal: signal ? AbortSignal.any([deadline, signal]) : deadline })
    if (!res.ok) {
      const data = z.object({ error: z.string() }).safeParse(await res.json())
      throw new HttpFailure(res.status, data.success ? data.data.error : 'HTTP ' + res.status)
    }
    return schema.parse(await res.json())
  }
  private capabilities(activeRuns: number) {
    const customProviders = loadVault(this.config.vaultDir).acps?.providers
    const detectedPresets = detectAcpPresets(process.env, { customProviders }).filter(item => item.available)
      .map(item => ({ ...item, args: [], reason: undefined }))
    return { detectedPresets, platform: process.platform, herdrAvailable: detectHerdrCli().available,
      workload: { activeRuns, queuedRuns: 0 } }
  }
  register(signal: AbortSignal, activeRuns = 0) {
    return this.post('/api/nodes/register', { id: this.config.nodeId, tags: this.config.tags,
      maxConcurrency: this.config.maxConcurrency, metadata: { platform: process.platform }, ...this.capabilities(activeRuns) }, online, signal)
  }
  heartbeat(activeJobIds: string[], health: { uptimeMs: number; memoryFreeMb: number }, signal: AbortSignal) {
    return this.post(this.path + '/heartbeat', { activeRuns: activeJobIds.length, activeJobIds, health, ...this.capabilities(activeJobIds.length) }, online, signal)
  }
  async claim(signal: AbortSignal) { return (await this.post(this.path + '/jobs/claim', {}, claimed, signal)).job }
  event(jobId: string, type: string, payload: unknown, signal: AbortSignal) {
    return this.post(this.path + '/jobs/' + encodeURIComponent(jobId) + '/events', { type, payload }, ack, signal)
  }
  complete(jobId: string, data: Completion) {
    return this.post(this.path + '/jobs/' + encodeURIComponent(jobId) + '/complete', data, ack)
  }
  unregister() { return this.post(this.path + '/unregister', {}, ack) }
}

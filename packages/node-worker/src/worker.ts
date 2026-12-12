import { freemem, uptime } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { DaemonClient, HttpFailure, type Completion, type Job } from './client.js'
import { WorkerConfig } from './config.js'
import { execute, type ExecutorOptions } from './executor.js'
import type { z } from 'zod'

export class NodeWorker {
  readonly config
  private client
  private controller = new AbortController()
  private active = new Map<string, Promise<void>>()
  private running?: Promise<void>
  constructor(config: z.input<typeof WorkerConfig>, private options: ExecutorOptions = {}) {
    this.config = WorkerConfig.parse(config)
    this.client = new DaemonClient(this.config)
  }
  start() { return this.running ??= this.loop() }
  async stop() {
    this.controller.abort(new Error('Worker stopped'))
    await this.running
  }
  private async work(job: Job) {
    const signal = this.controller.signal
    let result: Completion
    try { result = await execute(this.config, job, this.client, signal, this.options) }
    catch (error) { result = { status: 'failed', errorSummary: String(error) } }
    let backoff = this.config.reconnectBaseDelayMs
    for (;;) {
      try { await this.client.complete(job.jobId, result); return }
      catch (error) {
        if (signal.aborted || (error instanceof HttpFailure && error.status < 500)) throw error
        await delay(backoff, undefined, { signal })
        backoff = Math.min(backoff * 2, this.config.reconnectMaxDelayMs)
      }
    }
  }
  private async loop() {
    const signal = this.controller.signal
    const c = this.config
    let registered = false, online = false, nextHeartbeat = 0
    let backoff = c.reconnectBaseDelayMs
    try {
      while (!signal.aborted) {
        try {
          if (!online) {
            await this.client.register(signal, this.active.size)
            registered = online = true
            nextHeartbeat = 0
          }
          if (Date.now() >= nextHeartbeat) {
            await this.client.heartbeat([...this.active.keys()], { uptimeMs: uptime() * 1000, memoryFreeMb: freemem() / 1048576 }, signal)
            nextHeartbeat = Date.now() + c.heartbeatIntervalMs
          }
          while (this.active.size < c.maxConcurrency && !signal.aborted) {
            const job = await this.client.claim(signal)
            if (!job) break
            const work = this.work(job).catch(error => console.error('Remote result delivery failed:', String(error)))
              .finally(() => this.active.delete(job.jobId))
            this.active.set(job.jobId, work)
          }
          backoff = c.reconnectBaseDelayMs
          await delay(Math.min(c.pollIntervalMs, Math.max(1, nextHeartbeat - Date.now())), undefined, { signal })
        } catch (error) {
          if (signal.aborted) break
          if (error instanceof HttpFailure && error.status < 500 && error.status !== 404) throw error
          online = false
          await delay(backoff, undefined, { signal })
          backoff = Math.min(backoff * 2, c.reconnectMaxDelayMs)
        }
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      this.controller.abort()
      await Promise.all(this.active.values())
      if (registered) {
        try { await this.client.unregister() }
        catch (error) { console.error('Unregister failed:', String(error)) }
      }
    }
  }
}

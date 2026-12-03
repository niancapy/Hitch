import { z } from 'zod'

interface Job { start(): void; cancel(): void; promise: Promise<unknown> }
export class TaskScheduler {
  private running = new Map<string, Job>()
  private queued = new Map<string, Job>()
  private closed = false
  constructor(private maxConcurrent: number) { z.int().positive().parse(maxConcurrent) }
  enqueue<T>(taskId: string, runFn: (signal: AbortSignal) => Promise<T>) {
    if (this.closed) throw new Error('Scheduler closed')
    if (this.has(taskId)) throw new Error('Duplicate taskId')
    const controller = new AbortController()
    let resolve!: (value: T) => void, reject!: (reason: unknown) => void
    const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail })
    const start = async () => {
      try { controller.signal.throwIfAborted(); resolve(await runFn(controller.signal)) }
      catch (error) { reject(error) }
      finally { this.running.delete(taskId); this.drain() }
    }
    this.queued.set(taskId, { promise, start, cancel: () => {
      controller.abort()
      if (this.queued.delete(taskId)) reject(controller.signal.reason)
    } })
    this.drain()
    return { taskId, promise }
  }
  private drain() {
    if (this.closed || this.running.size >= this.maxConcurrent) return
    const next = this.queued.entries().next().value
    if (!next) return
    const [id, job] = next
    this.queued.delete(id)
    this.running.set(id, job)
    job.start()
  }
  has(id: string) { return this.queued.has(id) || this.running.has(id) }
  cancel(id: string) { (this.queued.get(id) ?? this.running.get(id))?.cancel() }
  getStats() { return { active: this.running.size, queued: this.queued.size, maxConcurrent: this.maxConcurrent } }
  async shutdown() {
    this.closed = true
    const jobs = [...this.queued.values(), ...this.running.values()]
    const settled = Promise.allSettled(jobs.map(job => job.promise))
    for (const job of jobs) job.cancel()
    await settled
  }
}

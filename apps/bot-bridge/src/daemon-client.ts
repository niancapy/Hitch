import { ApprovalSchema, ArtifactSchema, EventRecordSchema, RunSchema, TaskSchema, type EventRecord } from '@hitch/shared'
import { setTimeout as delay } from 'node:timers/promises'
import { request as http } from 'node:http'
import { request as https } from 'node:https'
import { FeishuError } from './feishu-client.js'
import { z } from 'zod'
import { resolveConfig, type Config, type SecretResolver } from './config.js'

const approval = ApprovalSchema.extend({ task_id: z.string().nullable() })
export type BridgeApproval = z.infer<typeof approval>
export class DaemonError extends Error {
  constructor(readonly status: number) { super('Daemon HTTP ' + status) }
}
export class DaemonClient {
  private cursor = 0
  private controller?: AbortController
  private loop?: Promise<void>
  lastFailure?: { stage: 'connect' | 'read' | 'parse' | 'deliver', status?: number, apiCode?: number }
  streamState: 'stopped' | 'connecting' | 'connected' | 'retrying' | 'error' = 'stopped'
  constructor(private config: Config, resolver?: SecretResolver) { this.config = resolveConfig(config, resolver) }
  private get headers(): Record<string, string> {
    return this.config.authToken ? { Authorization: 'Bearer ' + this.config.authToken } : {}
  }
  private async request(path: string, body?: object): Promise<unknown> {
    const res = await fetch(new URL(path, this.config.daemonUrl), {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), redirect: 'error',
      headers: { ...this.headers, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(10000),
    })
    if (!res.ok) { await res.body?.cancel(); throw new DaemonError(res.status) }
    return res.json()
  }
  async prompt(text: string, lifecycle?: AbortSignal) {
    const signals = lifecycle ? [lifecycle] : []
    if (this.config.promptTimeoutMs) signals.push(AbortSignal.timeout(this.config.promptTimeoutMs))
    const signal = AbortSignal.any(signals)
    // Native fetch also imposes a headers deadline while the daemon waits for human approval.
    const url = new URL('/api/main-agent/prompt', this.config.daemonUrl)
    const request = url.protocol === 'https:' ? https : http
    const data = await new Promise<unknown>((resolve, reject) => {
      const req = request(url, { method: 'POST', signal, headers: { ...this.headers, 'Content-Type': 'application/json' } }, async res => {
        try {
          if (res.statusCode! < 200 || res.statusCode! >= 300) {
            res.destroy()
            throw new DaemonError(res.statusCode!)
          }
          const chunks: Buffer[] = []
          for await (const chunk of res) chunks.push(chunk)
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch (error) { reject(signal.aborted ? signal.reason : error) }
      })
      req.on('error', error => reject(signal.aborted ? signal.reason : error))
      req.end(JSON.stringify({ text }))
    })
    const result = z.object({ text: z.string(), errorMessage: z.string().optional() }).parse(data)
    if (result.errorMessage) throw new Error('Main Agent failed')
    return result.text
  }
  async approvals() { return approval.array().parse(await this.request('/api/approvals')) }
  async decide(id: string, status: 'approved' | 'rejected', decision_note?: string) {
    return approval.parse(await this.request('/api/approvals/' + encodeURIComponent(id) + '/decide', { status, decision_note, decided_via: 'feishu' }))
  }
  async task(id: string) {
    return z.object({ task: TaskSchema, runs: RunSchema.array(), artifacts: ArtifactSchema.array() }).parse(await this.request('/api/tasks/' + encodeURIComponent(id)))
  }
  start(onEvent: (event: EventRecord) => Promise<void>) {
    if (this.loop) return
    this.controller = new AbortController()
    this.loop = this.subscribe(this.controller.signal, onEvent)
  }
  private async subscribe(signal: AbortSignal, onEvent: (event: EventRecord) => Promise<void>) {
    while (!signal.aborted) {
      this.streamState = 'connecting'
      let stage: NonNullable<DaemonClient['lastFailure']>['stage'] = 'connect'
      const connection = new AbortController()
      const timer = setTimeout(() => connection.abort(), 10000)
      try {
        const res = await fetch(new URL('/api/events/stream?afterSeq=' + this.cursor, this.config.daemonUrl), {
          headers: { ...this.headers, 'Last-Event-ID': String(this.cursor), Accept: 'text/event-stream' },
          signal: AbortSignal.any([signal, connection.signal]), redirect: 'error',
        })
        clearTimeout(timer)
        if (!res.ok || !res.body) throw new DaemonError(res.status)
        this.streamState = 'connected'
        stage = 'read'
        let buffer = ''
        const decoder = new TextDecoder()
        for await (const chunk of res.body) {
          buffer += decoder.decode(chunk, { stream: true })
          const frames = buffer.replace(/\r\n/g, '\n').split('\n\n')
          buffer = frames.pop()!
          for (const frame of frames) {
            const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
            if (!data) continue
            stage = 'parse'
            const event = EventRecordSchema.parse(JSON.parse(data))
            if (event.seq > this.cursor) {
              stage = 'deliver'
              await onEvent(event)
              this.cursor = event.seq
            }
            stage = 'read'
          }
        }
        throw new Error('SSE stream ended')
      } catch (error) {
        if (signal.aborted) return
        const status = error instanceof DaemonError || error instanceof FeishuError ? error.status : undefined
        this.lastFailure = { stage, status, apiCode: error instanceof FeishuError ? error.apiCode : undefined }
        console.error('SSE failure', this.lastFailure)
        if (status === 401 || status === 403) {
          this.streamState = 'error'
          return
        }
      } finally { clearTimeout(timer); connection.abort() }
      if (!signal.aborted) {
        this.streamState = 'retrying'
        await delay(500, undefined, { signal }).catch(() => signal.throwIfAborted())
      }
    }
  }
  async close() {
    this.controller?.abort()
    try { await this.loop } catch (error) { if (!(error instanceof Error && error.name === 'AbortError')) throw error }
    this.loop = undefined
    this.streamState = 'stopped'
  }
}

import { MainAgentRuntimeResponseSchema, type MainAgentRuntime } from '@hitch/shared'

export class HttpError extends Error {
  constructor(readonly status: number, detail: string) {
    super('HTTP ' + status + ' ' + detail)
  }
}

export type PromptReply = { position: number } | { text: string; errorMessage?: string; interrupted?: boolean }

export function promptText(reply: PromptReply) {
  if ('position' in reply) return '已排队 #' + reply.position
  if (reply.errorMessage) throw new Error(reply.errorMessage)
  return reply.interrupted ? [reply.text.trimEnd(), '已中断'].filter(Boolean).join('\n') : reply.text
}

export class Client {
  readonly base: URL
  constructor(url: string, private token?: string, readonly timeout = 30000,
    readonly ssh?: { target: string; signal: AbortSignal }) {
    this.base = new URL(url)
    if (!['http:', 'https:'].includes(this.base.protocol)) throw new Error('Expected HTTP(S) daemon URL')
  }

  get remote() {
    return !!this.ssh || !['localhost', '[::1]'].includes(this.base.hostname) && !/^127(?:\.\d+){3}$/.test(this.base.hostname)
  }

  async getMainAgentRuntime() { return MainAgentRuntimeResponseSchema.parse(await this.request('/api/main-agent/runtime')) }
  async setMainAgentRuntime(payload: MainAgentRuntime) { return MainAgentRuntimeResponseSchema.parse(await this.request('/api/main-agent/runtime', payload)) }

  private async fetch(path: string, init: RequestInit & { signal: AbortSignal }) {
    const headers = new Headers(init.headers)
    if (this.token && !(this.ssh && path === '/health')) headers.set('Authorization', 'Bearer ' + this.token)
    const signal = this.ssh ? AbortSignal.any([init.signal, this.ssh.signal]) : init.signal
    const res = await fetch(new URL(path, this.base), { ...init, signal, headers, redirect: 'error' })
    if (!res.ok) {
      const body = await res.text()
      let detail = body
      try { detail = (JSON.parse(body) as { error?: string }).error ?? body } catch { /* Plain-text HTTP error. */ }
      throw new HttpError(res.status, detail)
    }
    return res
  }

  async request<T = unknown>(path: string, body?: unknown, signal = AbortSignal.timeout(this.timeout)): Promise<T> {
    const res = await this.fetch(path, { signal,
      ...(body !== undefined && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
    return res.json() as Promise<T>
  }

  async *events(taskId: string | undefined, afterSeq: number, signal: AbortSignal, lastEventId?: string, onOpen?: () => void) {
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(new Error('SSE connection timed out')), this.timeout)
    try {
      const query = new URLSearchParams({ ...(taskId !== undefined && { taskId }), afterSeq: String(afterSeq) })
      const res = await this.fetch('/api/events/stream?' + query, {
        signal: AbortSignal.any([signal, controller.signal]),
        headers: { Accept: 'text/event-stream', ...(lastEventId && { 'Last-Event-ID': lastEventId }) },
      })
      clearTimeout(deadline)
      if (res.headers.get('content-type')?.split(';')[0] !== 'text/event-stream') throw new Error('Expected event stream')
      onOpen?.()
      const reader = res.body!.getReader()
      const decoder = new TextDecoder()
      let buffer = '', id = lastEventId ?? '', event = '', skipLF = false
      let data: string[] = []
      try {
        while (true) {
          const chunk = await reader.read()
          if (chunk.done) break
          let part = decoder.decode(chunk.value, { stream: true })
          if (skipLF && part.startsWith('\n')) part = part.slice(1)
          skipLF = part.endsWith('\r')
          buffer += part.replace(/\r\n?/g, '\n')
          let end: number
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end)
            buffer = buffer.slice(end + 1)
            if (!line) {
              if (data.length) yield { id, event: event || 'message', data: data.join('\n') }
              data = []; event = ''
              continue
            }
            const colon = line.indexOf(':')
            const field = colon < 0 ? line : line.slice(0, colon)
            const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
            if (field === 'data') data.push(value)
            if (field === 'event') event = value
            if (field === 'id' && !value.includes('\0')) id = value
          }
        }
      } finally { await reader.cancel(); reader.releaseLock() }
    } catch (error) { if (!signal.aborted) throw error }
    finally { clearTimeout(deadline); controller.abort() }
  }
}

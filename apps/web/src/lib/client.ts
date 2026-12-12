export class HttpError extends Error {
  constructor(
    readonly status: number,
    detail: string,
  ) {
    super('HTTP ' + status + ' ' + detail)
  }
}
export class Client {
  readonly base: URL
  constructor(
    url: string,
    private token?: string,
    readonly timeout = 30000,
  ) {
    this.base = new URL(url || '/', typeof window === 'undefined' ? undefined : window.location.origin)
    if (!['http:', 'https:'].includes(this.base.protocol)) throw new Error('Expected HTTP(S) daemon URL')
  }

  private async fetch(path: string, init: RequestInit) {
    const headers = new Headers(init.headers)
    if (this.token && path !== '/health') headers.set('Authorization', 'Bearer ' + this.token)
    const res = await fetch(new URL(this.base.origin + this.base.pathname.replace(/\/+$/, '') + path), {
      ...init,
      headers,
      redirect: 'error',
    })
    if (!res.ok) {
      const body = await res.text()
      let detail = body
      try {
        detail = (JSON.parse(body) as { error?: string }).error ?? body
      } catch {
        /* Plain-text HTTP error. */
      }
      throw new HttpError(res.status, detail)
    }
    return res
  }

  async request<T = unknown>(
    path: string,
    body?: unknown,
    signal = AbortSignal.timeout(this.timeout),
  ): Promise<T> {
    const res = await this.fetch(path, {
      signal,
      ...(body !== undefined && {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    })
    return res.json() as Promise<T>
  }

  async *events(
    taskId: string,
    afterSeq: number | 'live',
    signal: AbortSignal,
    lastEventId?: string,
    connected?: () => void,
  ) {
    const controller = new AbortController()
    const deadline = setTimeout(() => controller.abort(new Error('SSE connection timed out')), this.timeout)
    try {
      const query = new URLSearchParams({ ...(taskId && { taskId }), ...(afterSeq === 'live' ? { live: 'true' } : { afterSeq: String(afterSeq) }) })
      const res = await this.fetch('/api/events/stream?' + query, {
        signal: AbortSignal.any([signal, controller.signal]),
        headers: { Accept: 'text/event-stream', ...(lastEventId && { 'Last-Event-ID': lastEventId }) },
      })
      clearTimeout(deadline)
      if (res.headers.get('content-type')?.split(';')[0] !== 'text/event-stream')
        throw new Error('Expected event stream')
      const reader = res.body!.getReader()
      connected?.()
      const decoder = new TextDecoder()
      let buffer = '',
        id = lastEventId ?? '',
        event = '',
        skipLF = false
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
              data = []
              event = ''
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
      } finally {
        await reader.cancel()
        reader.releaseLock()
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      clearTimeout(deadline)
      controller.abort()
    }
  }
}

import { useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { EventRecordSchema, type EventRecord } from '@hitch/shared'
import { HttpError, type Client } from './client.js'
import { graphemes, type ChatLine } from './markdown.js'

export const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function useResource<T>(client: Client, path: string | undefined, revision: number) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>()
  const refresh = useRef<() => void>(undefined)
  useEffect(() => {
    if (!path) { setResult(undefined); return }
    const stop = new AbortController()
    let loading = false
    let pending = false
    refresh.current = async () => {
      if (loading) { pending = true; return }
      loading = true
      do {
        pending = false
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(client.timeout)])
        try {
          const data = await client.request<T>(path, undefined, signal)
          if (!stop.signal.aborted) setResult({ path, data })
        } catch (error) {
          if (!stop.signal.aborted) setResult({ path, error: message(error) })
        }
      } while (pending && !stop.signal.aborted)
      loading = false
    }
    return () => { refresh.current = undefined; stop.abort() }
  }, [client, path])
  useEffect(() => { refresh.current?.() }, [client, path, revision])
  return result?.path === path ? result : undefined
}

type ReplyFrame = { text: string; thought: string; activity: string; final?: ChatLine }
const empty: ReplyFrame = { text: '', thought: '', activity: '' }
const frameMs = 55

export function useReply() {
  const [frame, setFrame] = useState(empty)
  const buffer = useRef({ ...empty, shown: 0, step: 0 })
  const timer = useRef<NodeJS.Timeout>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  function clear() {
    clearTimeout(timer.current)
    timer.current = undefined
    buffer.current = { ...empty, shown: 0, step: 0 }
    setFrame(empty)
  }

  function paint() {
    timer.current = undefined
    const reply = buffer.current
    const remaining = reply.text.length - reply.shown
    // Catch up quickly on large bursts, without splitting emoji or combining marks.
    const step = reply.step || Math.max(8, Math.ceil(remaining / 2))
    if (remaining > step) {
      const next = graphemes.segment(reply.text).containing(reply.shown + step - 1)!
      reply.shown = next.index + next.segment.length
    } else reply.shown = reply.text.length
    if (reply.shown < reply.text.length) timer.current = setTimeout(paint, frameMs)
    else if (reply.final) return clear()
    setFrame({ text: reply.text.slice(0, reply.shown), thought: reply.thought, activity: reply.activity, final: reply.final })
  }

  function setActivity(activity: string) {
    buffer.current.activity = activity
    buffer.current.thought = ''
    setFrame(previous => ({ ...previous, activity, thought: '' }))
  }

  function append(delta: string, thinking = false) {
    const reply = buffer.current
    reply.activity = ''
    if (thinking) reply.thought = (reply.thought + delta).slice(-512)
    else { reply.thought = ''; reply.text += delta }
    timer.current ??= setTimeout(paint, frameMs)
  }

  function finish(line: ChatLine) {
    const reply = buffer.current
    const remaining = line.text.length - reply.shown
    if (remaining < (reply.shown ? 12 : 3) || !line.text.startsWith(reply.text.slice(0, reply.shown))) return clear()
    clearTimeout(timer.current)
    buffer.current = { ...empty, text: line.text, shown: reply.shown, final: line, step: Math.ceil(remaining / 5) }
    paint()
  }
  return { ...frame, append, finish, clear, setActivity }
}

export function useEvents(client: Client, retry: number, showEvents: boolean, onChat: (event: EventRecord) => void) {
  const chat = useRef(onChat)
  const visible = useRef(showEvents)
  useLayoutEffect(() => { chat.current = onChat; visible.current = showEvents })
  const cursor = useRef(0)
  const rows = useRef<EventRecord[]>([])
  const [, redraw] = useReducer(n => n + 1, 0)
  const [status, setStatus] = useState('重连中')
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const stop = new AbortController()
    let reconnect: NodeJS.Timeout | undefined
    let refresh: NodeJS.Timeout | undefined
    let repaint: NodeJS.Timeout | undefined
    async function connect() {
      try {
        for await (const packet of client.events(undefined, cursor.current, stop.signal, undefined, () => {
          setStatus('已连接')
          setError('')
        })) {
          const event = EventRecordSchema.parse(JSON.parse(packet.data))
          if (event.seq <= cursor.current) continue
          cursor.current = event.seq
          rows.current.push(event)
          if (rows.current.length > 200) rows.current.shift()
          if (visible.current) repaint ??= setTimeout(() => { repaint = undefined; redraw() }, 80)
          if (event.event_type.startsWith('chat_session_')) chat.current(event)
          if (event.event_type.endsWith('_chunk') || event.event_type === 'chat_session_tool_call') continue
          refresh ??= setTimeout(() => { refresh = undefined; setRevision(n => n + 1) }, 100)
        }
        if (!stop.signal.aborted) setError('Daemon 已关闭事件流')
      } catch (cause) {
        if (stop.signal.aborted || client.ssh?.signal.aborted) return
        setError(message(cause))
        if (cause instanceof HttpError && (cause.status === 401 || cause.status === 403)) {
          setStatus('鉴权失败')
          return
        }
      }
      if (!stop.signal.aborted && !client.ssh?.signal.aborted) {
        setStatus('重连中')
        reconnect = setTimeout(connect, 1000)
      }
    }
    void connect()
    return () => { stop.abort(); clearTimeout(refresh); clearTimeout(reconnect); clearTimeout(repaint) }
  }, [client, retry])
  return { rows: rows.current, status, error, revision }
}

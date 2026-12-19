import { useEffect, useRef, useState } from 'react'
import type { AcpSessionModelState, AcpSessionModeState, ChatMessage, ChatSession, QueuedPrompt } from '@hitch/shared'
import { HttpError, type Client } from './client'
import { useResource } from './resource'
import { connectionError } from './runtimes'

export const base = '/api/main-agent/sessions'
export type Row = Omit<ChatSession, 'queued_prompts_json'> & { queued_count: number }
type Detail = { session: ChatSession; hasMore?: boolean; queuedPrompts: QueuedPrompt[]; messages: ChatMessage[]; models?: AcpSessionModelState; modes?: AcpSessionModeState; attachCommand?: string }
type Approval = { sessionId?: string; id: string; action_summary: string }
export type Block = { sessionUpdate: string; title?: string; toolCallId?: string; status?: string; content?: { text?: string } | { type: string; oldText?: string; newText?: string; path?: string }[] }
type Stream = { text: string; updates: Block[] }

function useSessionStream(client: Client, changed: (key?: string, message?: string) => void, tasksChanged?: () => void) {
  const [streams, stream] = useState<Record<string, Stream>>({})
  const [streamError, setStreamError] = useState('')
  const notify = useRef(changed)
  const tasks = useRef(tasksChanged)
  notify.current = changed
  tasks.current = tasksChanged
  useEffect(() => {
    const ctrl = new AbortController()
    let retry: number
    let reconnecting = false
    function connected() {
      if (ctrl.signal.aborted) return
      setStreamError('')
      notify.current()
      if (reconnecting) tasks.current?.()
    }
    async function connect() {
      try {
        for await (const event of client.events('', 'live', ctrl.signal, undefined, connected)) {
          if (ctrl.signal.aborted) return
          if (/^(board_changed|bot_changed|task_started|stage_transition|dispatch_error|remote_completed|remote_queued|remote_claimed|approval_)/.test(event.event)) tasks.current?.()
          if (!/^(chat_session_|approval_)/.test(event.event)) continue
          const payload = JSON.parse(JSON.parse(event.data).payload_json)
          const key = payload.sessionId
          if (!key) continue
          if (payload.update || payload.text !== undefined) {
            stream(previous => {
              const old = previous[key] ?? { text: '', updates: [] }
              return { ...previous, [key]: { text: old.text + (payload.text ?? ''), updates: payload.update ? [...old.updates, payload.update] : old.updates } }
            })
          } else {
            if (['idle', 'done'].includes(payload.attention_state)) stream(previous => {
              const next = { ...previous }; delete next[key]; return next
            })
            notify.current(key, payload.message)
          }
        }
      } catch (cause) {
        if (ctrl.signal.aborted) return
        setStreamError(connectionError(cause, client))
        if (cause instanceof HttpError && (cause.status === 401 || cause.status === 403)) return
      }
      if (ctrl.signal.aborted) return
      reconnecting = true
      retry = window.setTimeout(connect, 2000)
    }
    void connect()
    return () => { ctrl.abort(); clearTimeout(retry) }
  }, [client])

  return { streams, streamError }
}

export function useSessions(client: Client, id: string, tasksChanged?: () => void, workspaceRevision = 0) {
  const [error, fail] = useState('')
  const [revision, revise] = useState(0)
  const [listRevision, reviseList] = useState(0)
  const [detail, show] = useState<Detail & { signal: AbortSignal }>()
  const [detailError, setDetailError] = useState('')
  const [loading, setLoading] = useState(false)
  const request = useRef<AbortController | null>(null)
  const path = base + '/' + encodeURIComponent(id)
  function refresh(key?: string, message?: string) {
    reviseList(value => value + 1)
    if (key && key !== id) return
    if (message) fail(message)
    revise(value => value + 1)
  }
  const { streams, streamError } = useSessionStream(client, refresh, tasksChanged)
  const list = useResource<Row[]>(client, base, listRevision + workspaceRevision, undefined, true)
  const approvals = useResource<Approval[]>(client, id ? '/api/approvals' : null, revision + workspaceRevision, undefined, true)
  useEffect(() => { show(undefined) }, [client, id])
  useEffect(() => {
    setLoading(false)
    setDetailError('')
    if (!id) return
    const ctrl = new AbortController()
    request.current = ctrl
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(client.timeout)])
    client.request<Detail>(path + '?limit=50', undefined, signal).then(response => {
      if (signal.aborted) return
      // Keep the previous messages visible, but only the current request may mark them read.
      const page = { ...response, signal: ctrl.signal }
      show(previous => {
        if (!previous) return page
        const overlap = previous.messages.findIndex(item => item.id === page.messages[0]?.id)
        if (overlap < 1) return page
        return { ...page, hasMore: previous.hasMore, messages: [...previous.messages.slice(0, overlap), ...page.messages] }
      })
    }).catch(cause => { if (!ctrl.signal.aborted) setDetailError(connectionError(cause, client)) })
    return () => ctrl.abort()
  }, [client, id, path, revision, workspaceRevision])

  const data = detail?.session.id === id ? detail : undefined
  async function loadOlder() {
    const first = data?.messages[0]
    if (!first || loading) return
    const ctrl = request.current!
    setLoading(true)
    fail('')
    try {
      const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(client.timeout)])
      const page = await client.request<Detail>(path + '?limit=50&before=' + encodeURIComponent(first.id), undefined, signal)
      if (!signal.aborted) show(previous => previous && { ...previous, hasMore: page.hasMore,
        messages: [...page.messages, ...previous.messages] })
    } catch (cause) {
      if (!ctrl.signal.aborted) fail(connectionError(cause, client))
    } finally {
      if (!ctrl.signal.aborted) setLoading(false)
    }
  }
  return { rows: list.data ?? [], approvals: approvals.data ?? [], data, live: streams[id], path, revision,
    error: { message: error || list.error || approvals.error, detail: detailError, stream: streamError },
    fail, refresh, loadOlder, loading }
}

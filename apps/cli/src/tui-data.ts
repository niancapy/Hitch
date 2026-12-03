import { useEffect, useRef, useState } from 'react'
import { EventRecordSchema, type EventRecord } from '@hitch/shared'
import type { Client } from './client.js'

export const message = (error: unknown) => error instanceof Error ? error.message : String(error)

export function useResource<T>(client: Client, path: string | undefined, revision: number) {
  const [result, setResult] = useState<{ path: string; data?: T; error?: string }>()
  const refresh = useRef<() => void>(undefined)
  useEffect(() => {
    if (!path) return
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

export function useEvents(client: Client, retry: number) {
  const cursor = useRef(0)
  const [rows, setRows] = useState<EventRecord[]>([])
  const [status, setStatus] = useState('重连中')
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    const stop = new AbortController()
    let reconnect: NodeJS.Timeout | undefined
    let refresh: NodeJS.Timeout | undefined
    async function connect() {
      try {
        for await (const packet of client.events(undefined, cursor.current, stop.signal, undefined, () => {
          setStatus('已连接')
          setError('')
        })) {
          const event = EventRecordSchema.parse(JSON.parse(packet.data))
          if (event.seq <= cursor.current) continue
          cursor.current = event.seq
          setRows(previous => [...previous.slice(-199), event])
          refresh ??= setTimeout(() => { refresh = undefined; setRevision(n => n + 1) }, 100)
        }
        if (!stop.signal.aborted) setError('Daemon 已关闭事件流')
      } catch (cause) {
        if (!stop.signal.aborted) setError(message(cause))
      }
      if (!stop.signal.aborted) {
        setStatus('重连中')
        reconnect = setTimeout(connect, 1000)
      }
    }
    void connect()
    return () => { stop.abort(); clearTimeout(refresh); clearTimeout(reconnect) }
  }, [client, retry])
  return { rows, status, error, revision }
}

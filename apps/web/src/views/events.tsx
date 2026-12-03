import { useEffect, useRef, useState } from 'react'
import type { EventRecord } from '@hitch/shared'
import { Client, HttpError } from '../lib/client'
import { pretty } from '../lib/format'
import { Alert } from '../components/ui/alert'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Badge } from '../components/ui/badge'
import { ScrollArea } from '../components/ui/scroll-area'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'

export function Events({
  client,
  initial = '',
  active,
}: {
  client: Client
  initial?: string
  active?: (v: boolean) => void
}) {
  const [task, setTask] = useState(initial),
    [paused, setPaused] = useState(false),
    [rev, reconnect] = useState(0)
  const [rows, setRows] = useState<EventRecord[]>([]),
    [status, setStatus] = useState('连接中'),
    [error, setError] = useState('')
  const cursor = useRef(0)
  useEffect(() => {
    cursor.current = 0
    setRows([])
  }, [task, client])
  useEffect(() => {
    if (paused) {
      setStatus('已暂停')
      return
    }
    const ctrl = new AbortController()
    let timer: ReturnType<typeof setTimeout>,
      failures = 0
    function append(records: EventRecord[]) {
      const fresh = records.filter((r) => r.seq > cursor.current)
      if (!fresh.length || ctrl.signal.aborted) return
      cursor.current = fresh[fresh.length - 1]!.seq
      setRows((prev) => [...prev, ...fresh].slice(-2000))
    }
    async function follow() {
      setStatus('连接中')
      try {
        const query = new URLSearchParams({ afterSeq: String(cursor.current) })
        if (task) query.set('taskId', task)
        append(
          await client.request<EventRecord[]>(
            '/api/events?' + query,
            undefined,
            AbortSignal.any([ctrl.signal, AbortSignal.timeout(30000)]),
          ),
        )
        if (ctrl.signal.aborted) return
        setError('')
        for await (const frame of client.events(
          task,
          cursor.current,
          ctrl.signal,
          String(cursor.current),
          () => {
            setStatus('实时跟踪')
            active?.(true)
          },
        )) {
          append([JSON.parse(frame.data) as EventRecord])
          failures = 0
        }
        if (!ctrl.signal.aborted) throw new Error('事件连接已关闭')
      } catch (e) {
        if (ctrl.signal.aborted) return
        active?.(false)
        setError(String(e))
        if (e instanceof HttpError && e.status === 401) {
          setStatus('鉴权失败')
          return
        }
        setStatus('重连中')
        timer = setTimeout(follow, [1000, 2000, 5000][Math.min(failures++, 2)])
      }
    }
    void follow()
    return () => {
      ctrl.abort()
      clearTimeout(timer)
      active?.(false)
    }
  }, [task, client, paused, rev, active])
  return (
    <section className="events stack">
      <div className="row wrap">
        <Badge
          tone={
            (
              {
                实时跟踪: 'online',
                连接中: 'starting',
                重连中: 'blocked',
                已暂停: 'paused',
                鉴权失败: 'failed',
              } as Record<string, string>
            )[status]
          }
        >
          {status}
        </Badge>
        <Input
          aria-label="过滤任务 ID"
          placeholder="按任务 ID 过滤"
          value={task}
          onChange={(e) => setTask(e.target.value.trim())}
        />
        <Button variant="outline" onClick={() => setPaused(!paused)}>
          {paused ? '恢复' : '暂停'}
        </Button>
        <Button variant="ghost" onClick={() => setRows([])}>
          清空视图
        </Button>
      </div>
      <Alert>
        {error && (
          <>
            {error}{' '}
            <button
              onClick={() => {
                setPaused(false)
                reconnect((v) => v + 1)
              }}
            >
              立即重连
            </button>
          </>
        )}
      </Alert>
      <ScrollArea>
        {!rows.length && <small>等待事件到达…</small>}
        {rows.map((r) => (
          <Collapsible key={r.seq} className="event">
            <CollapsibleTrigger className="log">
              <code>#{r.seq}</code>
              <time>{new Date(r.created_at).toISOString().slice(11, 23)}</time>
              <Badge>{r.event_type}</Badge>
              <span>{r.payload_json}</span>
            </CollapsibleTrigger>
            {r.task_id && (
              <button onClick={() => setTask(r.task_id!)}>
                <code>{r.task_id}</code>
              </button>
            )}
            <CollapsibleContent>
              <pre>{pretty(r.payload_json)}</pre>
              <Button
                variant="ghost"
                onClick={() =>
                  navigator.clipboard.writeText(pretty(r.payload_json)).catch((e) => setError(String(e)))
                }
              >
                复制 JSON
              </Button>
            </CollapsibleContent>
          </Collapsible>
        ))}
      </ScrollArea>
    </section>
  )
}

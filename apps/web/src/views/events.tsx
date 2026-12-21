import { useEffect, useRef, useState } from 'react'
import { ChevronRight, Copy, ListFilter, Pause, Play, Trash2, X } from 'lucide-react'
import type { EventRecord } from '@hitch/shared'
import { Client, HttpError } from '../lib/client'
import { pretty } from '../lib/format'
import { Alert } from '../components/ui/alert'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Badge } from '../components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'

const statusTones: Record<string, string> = {
  实时跟踪: 'online',
  连接中: 'starting',
  重连中: 'blocked',
  已暂停: 'paused',
  鉴权失败: 'failed',
}

function eventTone(type: string) {
  if (/(failed|error|rejected)$/.test(type)) return 'failed'
  if (/(completed|succeeded|approved)$/.test(type)) return 'done'
  if (/(queued|requested|blocked)$/.test(type)) return 'blocked'
  if (/^(approval|permission|review)_/.test(type)) return 'reviewing'
  return 'running'
}

function EventPayload({ raw }: { raw: string }) {
  const [message, setMessage] = useState('')
  const json = pretty(raw)
  return (
    <div className="flex items-start gap-2 bg-sidebar px-3 py-2">
      <pre className="min-w-0 flex-1 bg-transparent p-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{json}</pre>
      <Button
        size="sm"
        variant="ghost"
        aria-label="复制 JSON"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(json)
            setMessage('已复制')
          } catch {
            setMessage('复制失败')
          }
        }}
      >
        <Copy /><span aria-live="polite">{message || '复制 JSON'}</span>
      </Button>
    </div>
  )
}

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
      setError('')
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
    <section className="wb-pane h-full">
      <div className="wb-toolbar">
        <Badge className="max-sm:mr-auto" tone={statusTones[status]}>{status}</Badge>
        <div className="relative mr-auto flex min-w-36 max-w-80 flex-1 items-center max-sm:order-last max-sm:max-w-none max-sm:basis-full">
          <ListFilter className="pointer-events-none absolute left-2 text-muted-foreground" />
          <Input
            aria-label="过滤任务 ID"
            placeholder="按任务 ID 过滤"
            className="h-7 pr-11 pl-8 font-mono text-xs not-placeholder-shown:rounded-full not-placeholder-shown:border-running/30 not-placeholder-shown:bg-running/5"
            value={task}
            title={task}
            onChange={(e) => setTask(e.target.value.trim())}
          />
          {task && (
            <Button size="icon" variant="ghost" className="absolute right-0 size-7 rounded-full"
              aria-label="清除任务过滤" onClick={() => setTask('')}>
              <X />
            </Button>
          )}
        </div>
        <Button size="sm" variant="outline" onClick={() => setPaused(!paused)}>
          {paused ? <Play /> : <Pause />}{paused ? '恢复' : '暂停'}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setRows([])}>
          <Trash2 />清空视图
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
      <div className="wb-pane">
        {!rows.length && <small className="wb-empty">等待事件到达…</small>}
        {rows.map((r) => (
          <Collapsible key={r.seq} className="shrink-0 border-b hover:bg-hover data-[state=open]:bg-selected">
            <div className="flex items-center gap-2 px-3 max-sm:flex-wrap max-sm:gap-0">
              <CollapsibleTrigger className="group row min-h-8 min-w-0 flex-1 text-left max-lg:min-h-11 max-sm:basis-full">
                <ChevronRight className="text-muted-foreground group-data-[state=open]:rotate-90" />
                <code className="min-w-12 text-right text-muted-foreground tabular-nums">#{r.seq}</code>
                <time className="text-muted-foreground tabular-nums">{new Date(r.created_at).toISOString().slice(11, 23)}</time>
                <Badge tone={eventTone(r.event_type)} className="min-w-0 font-mono before:shrink-0">
                  <span className="truncate" title={r.event_type}>{r.event_type}</span>
                </Badge>
                <code className="flex-1 truncate text-muted-foreground max-sm:hidden">{r.payload_json}</code>
              </CollapsibleTrigger>
              {r.task_id && (
                <button className="max-w-1/4 truncate font-mono text-xs text-running hover:underline max-lg:min-h-11 max-sm:max-w-full"
                  title={'按任务过滤 · ' + r.task_id} onClick={() => setTask(r.task_id!)}>
                  {r.task_id}
                </button>
              )}
            </div>
            <CollapsibleContent>
              <EventPayload raw={r.payload_json} />
            </CollapsibleContent>
          </Collapsible>
        ))}
      </div>
    </section>
  )
}

import { useEffect, useState } from 'react'
import type { Approval } from '@hitch/shared'
import { Check } from 'lucide-react'
import { Client, HttpError } from '../lib/client'
import { useResource } from '../lib/resource'
import { label, pretty } from '../lib/format'
import { Card } from '../components/ui/card'
import { Button } from '../components/ui/button'
import { Badge } from '../components/ui/badge'
import { Alert } from '../components/ui/alert'
import { Textarea } from '../components/ui/textarea'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/sheet'
import { Diff } from '../components/diff'
import type { Detail } from './tasks'
import { ContextMenu } from './board'
type Pending = Omit<Approval, 'task_id'> & { task_id: string | null }

function Decision({ client, row, revision, done }: {
  client: Client
  row: Pending
  revision: number
  done: (message: string) => void
}) {
  const task = useResource<Detail>(
    client,
    row.task_id ? '/api/tasks/' + encodeURIComponent(row.task_id) : null,
    revision,
    undefined,
    true,
  )
  const [reject, setReject] = useState(false),
    [note, setNote] = useState(''),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  async function decide(status: 'approved' | 'rejected') {
    setBusy(true)
    setError('')
    try {
      await client.request('/api/approvals/' + encodeURIComponent(row.id) + '/decide', {
        status,
        decided_via: 'web',
        ...(status === 'rejected' && { decision_note: note.trim() || undefined }),
      })
      done(label(status))
    } catch (e) {
      if (e instanceof HttpError && [404, 409].includes(e.status)) done('审批已由其他人处理，队列已刷新')
      else setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  const diffs = task.data?.artifacts.filter((a) => a.kind === 'diff_summary')
  return (
    <div className="stack">
      <div className="actions">
        <Button disabled={busy} onClick={() => decide('approved')}>
          <Check />
          批准
        </Button>
        <Button variant="outline" disabled={busy} onClick={() => setReject(!reject)}>
          驳回
        </Button>
      </div>
      {reject && (
        <Card className="stack">
          <label>
            修改意见
            <Textarea
              onKeyDown={(e) => {
                if (!busy && !e.nativeEvent.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault()
                  void decide('rejected')
                }
              }}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <Button variant="destructive" disabled={busy} onClick={() => decide('rejected')}>
            确认驳回
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setReject(false)
              setNote('')
            }}
          >
            取消
          </Button>
        </Card>
      )}
      <Alert>{error}</Alert>
      <h2>{row.action_summary}</h2>
      <Badge tone={row.source}>{label(row.source)}</Badge>
      <code>{row.task_id || '无关联任务'}</code>
      <pre>{pretty(row.payload_json)}</pre>
      <Alert>{task.error}</Alert>
      {diffs?.map((a) => (
        <section key={a.id}>
          <h3>{a.title}</h3>
          <Diff content={a.content_md} />
        </section>
      ))}
      {diffs?.length === 0 && <small>关联任务暂无 Diff</small>}
    </div>
  )
}

export function Approvals({
  client,
  changed,
  initialTask = '',
  revision = 0,
}: {
  client: Client
  changed: () => void
  initialTask?: string
  revision?: number
}) {
  const [id, select] = useState(''),
    [mobile, setMobile] = useState(Boolean(initialTask) && window.innerWidth < 1024)
  const [handled, setHandled] = useState({ id: '', message: '', revision: 0 })
  const list = useResource<Pending[]>(client, '/api/approvals', handled.revision + revision, undefined, true)
  const rows = list.data?.filter(r => r.id !== handled.id)
  const row = id
    ? rows?.find(r => r.id === id)
    : rows?.find(r => !initialTask || r.task_id === initialTask)
  // Pin the first displayed approval so a queue update cannot redirect a decision.
  useEffect(() => {
    if (!id && row) select(current => current || row.id)
  }, [id, row])
  const removed = id && rows && !row
  const decision = row && (
    <Decision
      key={row.id}
      client={client}
      row={row}
      revision={revision}
      done={(message) => {
        setHandled(previous => ({ id: row.id, message, revision: previous.revision + 1 }))
        changed()
      }}
    />
  )
  return (
    <div className="split">
      <section className="queue">
        <h2>
          待审批 <small>{rows?.length}</small>
        </h2>
        <p role="status">
          {removed && (id === handled.id ? handled.message : '该审批已由其他人处理或已过期。')}
        </p>
        {initialTask && !id && rows && !row && <p>该任务当前没有待审批事项。</p>}
        <Alert>{list.error}</Alert>
        {rows?.map((r) => {
          const open = () => {
            select(r.id)
            setMobile(window.innerWidth < 1024)
          }
          return <ContextMenu key={r.id} actions={[{ label: '打开审批详情', onSelect: open }]}>
            <button
              className="item"
              aria-pressed={row?.id === r.id}
              onClick={open}
            >
              <Badge tone={r.source}>{label(r.source)}</Badge>
              <b>{r.action_summary}</b>
              <small>{new Date(r.created_at).toLocaleString()}</small>
            </button>
          </ContextMenu>
        })}
        {rows?.length === 0 && <small>当前没有待审批事项</small>}
      </section>
      <section className="detail desktop">{!mobile && decision}</section>
      <Sheet open={mobile && !!row} onOpenChange={setMobile}>
        {mobile && (
          <SheetContent>
            <SheetTitle>审批详情</SheetTitle>
            {decision}
          </SheetContent>
        )}
      </Sheet>
    </div>
  )
}

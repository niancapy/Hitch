import { useEffect, useState } from 'react'
import type { Approval } from '@hitch/shared'
import { Check, Inbox, X } from 'lucide-react'
import { Client, HttpError } from '../lib/client'
import { useResource } from '../lib/resource'
import { label, pretty } from '../lib/format'
import { Button } from '../components/ui/button'
import { Badge } from '../components/ui/badge'
import { Alert } from '../components/ui/alert'
import { Textarea } from '../components/ui/textarea'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/sheet'
import { Diff } from '../components/diff'
import type { Detail } from './tasks'
import { ContextMenu } from './board'
type Pending = Omit<Approval, 'task_id'> & { task_id: string | null }

function Decision({ client, row, revision, mobile, close, done }: {
  client: Client
  row: Pending
  revision: number
  mobile: boolean
  close: () => void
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
  const detail = (
    <>
      <div className="wb-pane gap-3 p-4 [overflow-wrap:anywhere]">
        <div className="row wrap">
          <Badge tone={row.source}>{label(row.source)}</Badge>
          <code className="text-muted-foreground">{row.task_id || '无关联任务'}</code>
        </div>
        <h2>{row.action_summary}</h2>
        <pre className="shrink-0 bg-background border whitespace-pre-wrap">{pretty(row.payload_json)}</pre>
        <Alert>{task.error}</Alert>
        {diffs?.map((a) => (
          <section key={a.id}>
            <h3 className="wb-section-label px-0">{a.title}</h3>
            <Diff content={a.content_md} />
          </section>
        ))}
        {diffs?.length === 0 && <small>关联任务暂无 Diff</small>}
      </div>
      <footer className="stack border-t bg-card p-3">
        <Alert>{error}</Alert>
        {reject && (
          <label>
            修改意见
            <Textarea
              rows={3}
              placeholder="可选，Ctrl / ⌘ + Enter 确认驳回"
              disabled={busy}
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
        )}
        <div className="row justify-end">
          {reject ? (
            <>
              <Button variant="ghost" disabled={busy} onClick={() => {
                setReject(false)
                setNote('')
              }}>取消</Button>
              <Button variant="destructive" disabled={busy} onClick={() => decide('rejected')}>
                确认驳回
              </Button>
            </>
          ) : (
            <>
              <Button variant="outline" disabled={busy} onClick={() => setReject(true)}>
                <X />驳回
              </Button>
              <Button disabled={busy} onClick={() => decide('approved')}>
                <Check />批准
              </Button>
            </>
          )}
        </div>
      </footer>
    </>
  )
  return mobile ? (
    <Sheet open onOpenChange={close}>
      <SheetContent className="flex flex-col bg-sidebar p-0 [&>h2]:mb-0">
        <SheetTitle className="wb-toolbar min-h-15">审批详情</SheetTitle>
        {detail}
      </SheetContent>
    </Sheet>
  ) : (
    <section className="wb-inspector w-auto flex-1">
      <h3 className="wb-toolbar">审批详情</h3>
      {detail}
    </section>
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
    [mobile, setMobile] = useState(window.innerWidth < 1024)
  const [showDetail, setShowDetail] = useState(!mobile || !!initialTask)
  useEffect(() => {
    function resize() {
      const narrow = window.innerWidth < 1024
      setMobile(narrow)
      if (!narrow) setShowDetail(true)
    }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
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
  return (
    <div className="flex h-full">
      <section className="wb-pane lg:max-w-[clamp(290px,36%,460px)]">
        <div className="wb-toolbar">
          <Inbox className="text-muted-foreground" />
          <h2 className="text-[13px]">待审批</h2>
          <Badge variant="secondary">{rows?.length}</Badge>
        </div>
        <p role="status" className="px-3 py-2 text-warning empty:hidden">
          {removed && (id === handled.id ? handled.message : '该审批已由其他人处理或已过期。')}
        </p>
        {initialTask && !id && rows && !row && <p className="p-3">该任务当前没有待审批事项。</p>}
        <Alert>{list.error}</Alert>
        <div className="wb-pane gap-1 p-2">
          {rows?.map((r) => {
            const open = () => {
              select(r.id)
              setShowDetail(true)
            }
            return <ContextMenu key={r.id} actions={[{ label: '打开审批详情', onSelect: open }]}>
              <button
                className="wb-list-row shrink-0 flex-col items-stretch gap-1 px-3 py-2 aria-pressed:bg-selected aria-pressed:shadow-[inset_3px_0_var(--primary)]"
                aria-pressed={showDetail && row?.id === r.id}
                onClick={open}
              >
                <span className="row justify-between">
                  <Badge tone={r.source}>{label(r.source)}</Badge>
                  <Badge tone="awaiting_approval">待审批</Badge>
                </span>
                <b className="line-clamp-2 [overflow-wrap:anywhere]">{r.action_summary}</b>
                <time className="text-muted-foreground">{new Date(r.created_at).toLocaleString()}</time>
              </button>
            </ContextMenu>
          })}
          {rows?.length === 0 && <small className="wb-empty">当前没有待审批事项</small>}
        </div>
      </section>
      {row && showDetail ? (
        <Decision
          key={row.id}
          client={client}
          row={row}
          revision={revision}
          mobile={mobile}
          close={() => setShowDetail(false)}
          done={(message) => {
            setHandled(previous => ({ id: row.id, message, revision: previous.revision + 1 }))
            changed()
          }}
        />
      ) : !mobile && (
        <div className="wb-inspector w-auto flex-1">
          <div className="wb-empty">选择审批查看详情</div>
        </div>
      )}
    </div>
  )
}

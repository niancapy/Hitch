import { useState } from 'react'
import type { Approval } from '@hitch/shared'
import { Check } from 'lucide-react'
import { Client, HttpError } from '../lib/client'
import { useResource } from '../lib/resource'
import { label, pretty } from '../lib/format'
import { Button } from '../components/ui/button'
import { Badge } from '../components/ui/badge'
import { Alert } from '../components/ui/alert'
import { Textarea } from '../components/ui/textarea'
import { Diff } from '../components/diff'
import type { Detail } from './tasks'
type Pending = Omit<Approval, 'task_id'> & { task_id: string | null }

function Decision({ client, row, done }: { client: Client; row: Pending; done: (message: string) => void }) {
  const task = useResource<Detail>(
    client,
    row.task_id ? '/api/tasks/' + encodeURIComponent(row.task_id) : null,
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
        ...(status === 'rejected' && { decision_note: note.trim() }),
      })
      done(label(status))
    } catch (e) {
      if (e instanceof HttpError && e.status === 409) done('审批已由其他人处理，队列已刷新')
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
        <div className="card stack">
          <label>
            修改意见
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <Button variant="destructive" disabled={busy || !note.trim()} onClick={() => decide('rejected')}>
            确认驳回
          </Button>
        </div>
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
  revision = 0,
}: {
  client: Client
  changed: () => void
  revision?: number
}) {
  const [rev, refresh] = useState(0),
    [id, select] = useState(''),
    [notice, setNotice] = useState('')
  const list = useResource<Pending[]>(client, '/api/approvals', rev + revision)
  const row = list.data?.find((r) => r.id === id) ?? list.data?.[0]
  return (
    <div className="split">
      <section className="queue">
        <h2>
          待审批 <small>{list.data?.length}</small>
        </h2>
        <p role="status">{notice}</p>
        <Alert>{list.error}</Alert>
        {list.data?.map((r) => (
          <button key={r.id} className="item" aria-pressed={row?.id === r.id} onClick={() => select(r.id)}>
            <Badge tone={r.source}>{label(r.source)}</Badge>
            <b>{r.action_summary}</b>
            <small>{new Date(r.created_at).toLocaleString()}</small>
          </button>
        ))}
        {list.data?.length === 0 && <small>当前没有待审批事项</small>}
      </section>
      <section className="detail">
        {row && (
          <Decision
            key={row.id}
            client={client}
            row={row}
            done={(s) => {
              setNotice(s)
              refresh((v) => v + 1)
              changed()
            }}
          />
        )}
      </section>
    </div>
  )
}

import { useState } from 'react'
import type { Task, Run, Artifact, EventRecord } from '@hitch/shared'
import { Plus, Activity } from 'lucide-react'
import { Client } from '../lib/client'
import { useResource } from '../lib/resource'
import { label, taskLabels } from '../lib/format'
import { Input } from '../components/ui/input'
import { Textarea } from '../components/ui/textarea'
import { Button } from '../components/ui/button'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Dialog, DialogContent, DialogTitle } from '../components/ui/dialog'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/sheet'
import { Tabs, TabsList, TabsContent, TabsTrigger } from '../components/ui/tabs'
import { Diff } from '../components/diff'
import { ProjectDirectory } from '../components/project-directory'

export type Detail = { task: Task; runs: Run[]; artifacts: Artifact[]; timeline?: EventRecord[] }

function TaskTimeline({ task, runs, artifacts, timeline = [] }: Detail) {
  const entries = [{ at: task.created_at, text: '创建任务' }]
  for (const event of timeline) {
    const data = JSON.parse(event.payload_json)
    let text: string
    switch (event.event_type) {
      case 'stage_transition': text = `${data.from} → ${label(data.to)}`; break
      case 'approval_requested': text = '请求审批 · ' + label(data.source); break
      case 'approval_decided': text = [label(data.status), data.decision_note].filter(Boolean).join(' · '); break
      case 'dispatch_error': text = '调度失败 · ' + data; break
      default: continue
    }
    entries.push({ at: event.created_at, text })
  }
  for (const run of runs) {
    entries.push({ at: run.started_at, text: `${run.role_id} 开始执行 · ${run.node_id}` })
    if (run.ended_at) entries.push({ at: run.ended_at, text: `${run.role_id} · ${label(run.status)}` })
  }
  for (const item of artifacts) entries.push({ at: item.created_at, text: '生成产物 · ' + item.title })
  return <ol className="stack">
    {entries.sort((a, b) => a.at - b.at).map(({ at, text }, index) => <li key={index}>
      <small className="tabular-nums">{new Date(at).toLocaleString()}</small>
      <p>{text}</p>
    </li>)}
  </ol>
}
type Template = { id: string; name: string }

export function QuickRun({ client, roles, created }: { client: Client; roles?: Template[]; created: (id: string) => void }) {
  const [open, setOpen] = useState(false),
    [kind, setKind] = useState('playbooks'),
    [id, setId] = useState('')
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const books = useResource<Template[]>(client, open && kind === 'playbooks' ? '/api/playbooks' : null)
  const templates = kind === 'playbooks' ? books.data : roles
  const historyKey = 'hitch.recent.' + client.base.origin + '.' + kind
  const recent: string[] = JSON.parse(localStorage.getItem(historyKey) || '[]')
  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const cwd = String(form.get('cwd')).trim()
    const title = String(form.get('title')).trim(),
      goal_md = String(form.get('goal')).trim()
    if (!title || !goal_md || !id.trim()) {
      setError('请填写 ID、标题和目标')
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await client.request<{ taskId: string }>(
        '/api/' + kind + '/' + encodeURIComponent(id.trim()) + '/run',
        { title, goal_md, created_by: 'web', cwd: cwd || undefined },
      )
      localStorage.setItem(
        historyKey,
        JSON.stringify([id.trim(), ...recent.filter((v) => v !== id.trim())].slice(0, 5)),
      )
      setOpen(false)
      created(result.taskId)
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        onClick={() => {
          setError('')
          setOpen(true)
        }}
      >
        <Plus />
        发起任务
      </Button>
      {open && (
        <DialogContent>
          <DialogTitle>发起任务</DialogTitle>
          <Tabs
            value={kind}
            onValueChange={(v) => {
              setKind(v)
              setId('')
            }}
          >
            <TabsList>
              <TabsTrigger value="playbooks">Playbook</TabsTrigger>
              <TabsTrigger value="roles">Role</TabsTrigger>
            </TabsList>
          </Tabs>
          <form className="stack" onSubmit={submit}>
            <label>
              {kind === 'roles' ? 'Role ID' : 'Playbook ID'}
              <Input required list="templates" value={id} onChange={(e) => setId(e.target.value)}
                placeholder={templates?.length ? '从列表选择或输入 ID' : '输入 ID'} />
            </label>
            <datalist id="templates">
              {templates?.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </datalist>
            {books.httpStatus !== 404 && <Alert>{books.error}</Alert>}
            {recent.length > 0 && (
              <div className="row">
                {recent.map((v) => (
                  <Button key={v} variant="secondary" onClick={() => setId(v)}>
                    {v}
                  </Button>
                ))}
              </div>
            )}
            <ProjectDirectory client={client} placeholder="输入 Git 项目的绝对路径" />
            <label>
              任务标题
              <Input required name="title" />
            </label>
            <label>
              目标描述
              <Textarea required name="goal" />
            </label>
            <Alert>{error}</Alert>
            <Button type="submit" disabled={busy}>
              创建任务
            </Button>
          </form>
        </DialogContent>
      )}
    </Dialog>
  )
}

type TaskActions = {
  logs: (id: string) => void
  openApprovals?: (id: string) => void
}

export function TaskDetail({ data, logs, openApprovals }: TaskActions & { data: Detail }) {
  const [copyStatus, setCopyStatus] = useState('')
  const { task, runs, artifacts } = data
  return (
    <div className="stack">
      <Badge tone={task.status}>{label(task.status)}</Badge>
      <h2>{task.title}</h2>
      <div className="row">
        <code>{task.id}</code>
        <Button
          variant="ghost"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(task.id)
              setCopyStatus('已复制')
            } catch {
              setCopyStatus('复制失败')
            }
          }}
        >
          复制 ID
        </Button>
        <small role="status">{copyStatus}</small>
      </div>
      <dl>
        {Object.entries({
          当前阶段: label(task.current_stage),
          项目: task.repo_path,
          Playbook: task.playbook_id,
          Role: task.assigned_role_id,
          分支: task.branch_name,
          工作目录: task.worktree_path,
          创建人: task.created_by,
          创建时间: new Date(task.created_at).toLocaleString(),
          更新时间: new Date(task.updated_at).toLocaleString(),
        }).map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v || '—'}</dd>
          </div>
        ))}
      </dl>
      <p className="whitespace-pre-wrap">{task.goal_md}</p>
      {task.status === 'awaiting_approval' && openApprovals && (
        <Button onClick={() => openApprovals(task.id)}>去审批</Button>
      )}
      <Button variant="outline" onClick={() => logs(task.id)}>
        <Activity />
        查看实时日志
      </Button>
      <Tabs defaultValue="runs">
        <TabsList>
          <TabsTrigger value="runs">运行 · {runs.length}</TabsTrigger>
          <TabsTrigger value="artifacts">产物 · {artifacts.length}</TabsTrigger>
          <TabsTrigger value="timeline">时间线</TabsTrigger>
        </TabsList>
        <TabsContent value="timeline"><TaskTimeline {...data} /></TabsContent>
        <TabsContent value="runs">
          {!runs.length && <small>暂无运行记录</small>}
          {runs.map((r) => (
            <article key={r.id}>
              <b>{r.role_id}</b> <Badge tone={r.status}>{label(r.status)}</Badge>
              <p>
                {r.driver_type} · {r.cli_preset} · {r.node_id}
              </p>
              <small>
                {Math.round(((r.ended_at ?? Date.now()) - r.started_at) / 1000)} s · USD {r.cost_usd ?? '—'}
              </small>
              <Alert>{r.error_summary}</Alert>
            </article>
          ))}
        </TabsContent>
        <TabsContent value="artifacts">
          {!artifacts.length && <small>暂无产物</small>}
          {artifacts.map((a) => (
            <article key={a.id}>
              <Badge tone={a.kind}>{a.kind}</Badge>
              <h3>{a.title}</h3>
              <small>
                v{a.version} · {a.created_by_role}
              </small>
              {a.kind === 'diff_summary' ? <Diff content={a.content_md} /> : <pre>{a.content_md}</pre>}
            </article>
          ))}
        </TabsContent>
      </Tabs>
    </div>
  )
}

export function Tasks({ client, logs, initial = '', roles, revision = 0, openApprovals, changed }: TaskActions & {
  client: Client
  roles?: Template[]
  initial?: string
  revision?: number
  changed?: () => void
}) {
  const [localRevision, refresh] = useState(0),
    [id, select] = useState(initial),
    [mobile, setMobile] = useState(Boolean(initial) && window.innerWidth < 1024)
  const [query, search] = useState(''),
    [status, filter] = useState('')
  const version = localRevision + revision
  const list = useResource<Task[]>(client, '/api/tasks', version, undefined, true)
  const detail = useResource<Detail>(client, id ? '/api/tasks/' + encodeURIComponent(id) : null, version, undefined, true)
  const rows = list.data?.filter(
    (t) =>
      (!status || status === t.status) &&
      [t.id, t.title, t.current_stage, t.assigned_role_id, t.playbook_id]
        .join(' ')
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  )
  function choose(value: string) {
    select(value)
    setMobile(window.innerWidth < 1024)
  }
  const content = (
    <>
      <Alert>{detail.error}</Alert>
      {detail.data ? (
        <TaskDetail data={detail.data} logs={logs} openApprovals={openApprovals} />
      ) : (
        <small>{id ? '正在读取任务…' : '选择任务查看详情'}</small>
      )}
    </>
  )
  return (
    <div className="split">
      <section className="queue">
        <div className="row">
          <h2>小队任务</h2>
          <QuickRun
            client={client}
            roles={roles}
            created={(v) => {
              refresh((n) => n + 1)
              choose(v)
              filter('')
              search('')
              changed?.()
            }}
          />
        </div>
        <Input
          aria-label="检索任务"
          placeholder="搜索标题、ID 或阶段…"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        <div className="filters">
          {['', ...Object.keys(taskLabels)].map((s) => (
            <button key={s} aria-pressed={s === status} onClick={() => filter(s)}>
              {s ? label(s) : '全部'} {list.data?.filter((t) => !s || s === t.status).length ?? 0}
            </button>
          ))}
        </div>
        <Alert>{list.error}</Alert>
        {rows?.map((t) => (
          <button key={t.id} className="item" aria-pressed={id === t.id} onClick={() => choose(t.id)}>
            <b>{t.title}</b>
            <span>
              <Badge tone={t.status}>{label(t.status)}</Badge>
              {t.current_stage !== t.status && <code className="ml-2">{t.current_stage}</code>}
            </span>
          </button>
        ))}
        {list.data?.length === 0 && <p>暂无任务，点击「发起任务」创建。</p>}
        {!!list.data?.length && rows?.length === 0 && (
          <p>
            暂无匹配任务{' '}
            <button
              onClick={() => {
                filter('')
                search('')
              }}
            >
              重置筛选
            </button>
          </p>
        )}
        {!list.data && !list.error && <small>正在加载任务…</small>}
      </section>
      <section className="detail desktop">{!mobile && content}</section>
      <Sheet open={mobile} onOpenChange={setMobile}>
        {mobile && (
          <SheetContent>
            <SheetTitle>任务详情</SheetTitle>
            {content}
          </SheetContent>
        )}
      </Sheet>
    </div>
  )
}

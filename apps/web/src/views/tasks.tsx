import { useEffect, useState } from 'react'
import { BoardDataSchema, type BoardCard, type Task, type Run, type Artifact, type EventRecord } from '@hitch/shared'
import { Plus, Activity, Columns3, List, Search, Folder, Play, X } from 'lucide-react'
import { Client, HttpError } from '../lib/client'
import { useResource } from '../lib/resource'
import { connectionError } from '../lib/runtimes'
import { folder, label, taskLabels } from '../lib/format'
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
import { BotManager, NewCard } from './bots'
import { BoardColumns, BoardEntry, CardDetail, boardLabels, boardRows, type Move } from './board'

export type Detail = { task: Task; runs: Run[]; artifacts: Artifact[]; timeline?: EventRecord[] }

function taskLabel(status: string, linked: boolean) {
  return linked && status === 'completed' ? '施工完成' : label(status)
}

function TaskTimeline({ task, runs, artifacts, timeline = [], linked }: Detail & { linked: boolean }) {
  const entries = [{ at: task.created_at, text: '创建任务' }]
  for (const event of timeline) {
    const data = JSON.parse(event.payload_json)
    let text: string
    switch (event.event_type) {
      case 'board_changed':
        text = ['卡片 ' + data.card_id, boardLabels[data.status as BoardCard['status']], data.note].filter(Boolean).join(' · ')
        break
      case 'stage_transition': text = `${data.from} → ${taskLabel(data.to, linked)}`; break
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
  return <ol className="stack task-timeline">
    {entries.sort((a, b) => a.at - b.at).map(({ at, text }, index) => <li key={index}>
      <small className="tabular-nums">{new Date(at).toLocaleString()}</small>
      <p>{text}</p>
    </li>)}
  </ol>
}
type Template = { id: string; name: string }

export function QuickRun({ client, roles, created, secondary }: {
  client: Client; roles?: Template[]; created: (id: string) => void; secondary?: boolean
}) {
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
        className="h-8 px-2"
        variant={secondary ? 'outline' : 'default'}
        onClick={() => {
          setError('')
          setOpen(true)
        }}
      >
        {secondary ? <Play /> : <Plus />}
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

export function TaskDetail({ data, logs, openApprovals, card }: TaskActions & { data: Detail; card?: BoardCard }) {
  const [copyStatus, setCopyStatus] = useState('')
  const { task, runs, artifacts } = data
  const linked = !!card || !!data.timeline?.some(event => event.event_type === 'board_changed')
  return (
    <div className="stack task-detail">
      <Badge tone={task.status}>{taskLabel(task.status, linked)}</Badge>
      <h2>{card?.title === task.title ? '关联任务' : task.title}</h2>
      <div className="row wrap">
        <code>{task.id}</code>
        <Button
          variant="ghost"
          size="sm"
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
          当前阶段: taskLabel(task.current_stage, linked),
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
      {card?.goal_md !== task.goal_md && <p className="whitespace-pre-wrap">{task.goal_md}</p>}
      {task.status === 'awaiting_approval' && openApprovals && (
        <Button onClick={() => openApprovals(task.id)}>去审批</Button>
      )}
      <Button variant="outline" onClick={() => logs(task.id)}>
        <Activity />
        查看实时日志
      </Button>
      <Tabs defaultValue="runs">
        <TabsList className="w-full [&>button]:flex-auto [&>button]:whitespace-nowrap [&>button]:px-1.5">
          <TabsTrigger value="runs">运行 · {runs.length}</TabsTrigger>
          <TabsTrigger value="artifacts">产物 · {artifacts.length}</TabsTrigger>
          <TabsTrigger value="timeline">时间线</TabsTrigger>
        </TabsList>
        <TabsContent value="timeline"><TaskTimeline {...data} linked={linked} /></TabsContent>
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
  const [localRevision, refresh] = useState(0)
  const [listMode, setListMode] = useState(false)
  const [target, select] = useState<{ task: string; card: string; note?: string; assigned?: string }>({ task: initial, card: '' })
  const [query, search] = useState('')
  const [status, filter] = useState('')
  const [project, setProject] = useState('')
  const [latest, update] = useState<BoardCard>()
  const [busy, setBusy] = useState(false)
  const [failure, fail] = useState('')
  const version = localRevision + revision
  const board = useResource(client, '/api/board', version, BoardDataSchema.parse, true)
  const list = useResource<Task[]>(client, '/api/tasks', version, undefined, true)
  const data = board.httpStatus === 404 ? undefined : board.data
  const columns = !!data && !listMode
  const cards = data?.cards ?? []
  // Keep a mutation response visible until the next board snapshot catches up.
  const merged = data && latest && !cards.some(card => card.id === latest.id && card.version >= latest.version)
    ? { ...data, cards: [latest, ...cards.filter(card => card.id !== latest.id)] } : data
  const card = merged?.cards.find(item => target.card ? item.id === target.card : item.task_id === target.task)
  const taskId = card?.task_id ?? target.task
  const detail = useResource<Detail>(client, taskId ? '/api/tasks/' + encodeURIComponent(taskId) : null, version, undefined, true)
  const all = boardRows(list.data ?? [], merged)
  const selected = card ?? list.data?.find(task => task.id === taskId)
  const projects = new Set(data?.bots.flatMap(bot => bot.projects))
  for (const { item } of all) if (item.repo_path) projects.add(item.repo_path)
  const needle = query.trim().toLowerCase()
  const matches = all.filter(({ item, bot, task }) =>
    (!project || item.repo_path === project) &&
    [item.title, item.id, item.repo_path, bot?.name, task?.id, task?.title, task?.current_stage,
      task?.assigned_role_id, task?.playbook_id].join(' ').toLowerCase().includes(needle))
  const rows = matches.filter(({ item }) => !status || item.status === status)
  const filters = Object.entries(data ? { ...taskLabels, ...boardLabels } : taskLabels)
    .filter(([key]) => !data || key === status || all.some(({ item }) => item.status === key))
  const counts = data ? matches : all
  const itemId = card?.id ?? taskId
  const title = card ? '卡片详情' : '任务详情'
  const dockWidth = data ? 1120 : 1024
  const [docked, setDocked] = useState(window.innerWidth >= dockWidth)
  useEffect(() => {
    const resize = () => setDocked(window.innerWidth >= dockWidth)
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [dockWidth])
  const sheet = !!itemId && !docked
  const canReview = !busy && !!data?.review_available
  const actions = { selected, choose, move, busy, canReview, logs, openApprovals }

  useEffect(() => {
    if (docked && itemId) {
      document.getElementById('board-item-' + itemId)?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
  }, [docked, itemId, columns, card?.status])

  function closeDetail() {
    select({ task: '', card: '' })
    fail('')
    if (docked) document.getElementById('board-item-' + itemId)?.focus()
  }

  function reload() {
    refresh(n => n + 1)
    changed?.()
  }
  function choose(item: BoardCard | Task) {
    fail('')
    select('task_id' in item ? { card: item.id, task: '' } : { card: '', task: item.id })
  }
  function resetFilters() {
    filter('')
    search('')
    setProject('')
  }
  async function move(item: BoardCard, change: Move) {
    if (busy) return
    if (item.task_id && target.task === item.task_id) select({ ...target, task: '', card: item.id })
    setBusy(true)
    fail('')
    try {
      update(await client.request<BoardCard>('/api/board/cards/' + encodeURIComponent(item.id),
        { version: item.version, ...change }))
      select(current => current.card === item.id ? { task: '', card: item.id } : current)
      reload()
    } catch (cause) {
      if (cause instanceof HttpError && cause.status === 409) {
        fail('卡片已变更，请核对最新状态后重试。')
        reload()
      } else fail(connectionError(cause, client))
    } finally {
      setBusy(false)
    }
  }
  const content = <div className="stack board-detail">
    {card && data && <CardDetail card={card} data={data} busy={busy} canReview={canReview}
      note={target.note} edit={note => select({ ...target, note })}
      assigned={target.assigned} assign={assigned => select({ ...target, assigned })}
      move={change => move(card, change)} />}
    {sheet && <Alert>{failure}</Alert>}
    <Alert>{detail.error}</Alert>
    {taskId && (detail.data?.task.id === taskId ?
      <TaskDetail key={taskId} data={detail.data} logs={logs} openApprovals={openApprovals} card={card} /> :
      !detail.error && <small>正在读取任务…</small>)}
  </div>
  const quick = <QuickRun client={client} roles={roles} secondary={!!data} created={task => {
    resetFilters()
    fail('')
    select({ task, card: '' })
    reload()
  }} />
  const searchBox = <Input aria-label="检索任务" type="search" className="pl-8 max-lg:text-base"
    placeholder={data ? '搜索任务、项目或 Bot…' : '搜索标题、ID 或阶段…'}
    value={query} onChange={event => search(event.target.value)} />
  if (!board.data && !board.error) return <p role="status" className="p-6 muted">正在加载任务…</p>
  return (
    <div className="task-board">
      <div className="wb-toolbar board-toolbar">
        {data ? <div className="board-project">
          <Folder />
          <select aria-label="筛选项目" value={project} title={project} onChange={event => setProject(event.target.value)}>
            <option value="">全部项目</option>
            {[...projects].sort().map(path => <option key={path} value={path}>{folder(path)} · {path}</option>)}
          </select>
        </div> : <h2>小队任务</h2>}
        <div className="board-search"><Search />{searchBox}</div>
        {data && <div className="board-switch" role="group" aria-label="任务视图">
          <button aria-pressed={columns} onClick={() => { setListMode(false); filter('') }}><Columns3 />看板</button>
          <button aria-pressed={listMode} onClick={() => setListMode(true)}><List />列表</button>
        </div>}
        <div className="board-actions">
          {data && <BotManager client={client} data={data} changed={reload} />}
          {quick}
          {data && <NewCard client={client} data={data} project={project} created={item => {
            resetFilters()
            update(item)
            choose(item)
            reload()
          }} />}
        </div>
      </div>
      {board.httpStatus !== 404 && <Alert>{board.error}</Alert>}
      <Alert>{list.error}</Alert>
      {!sheet && <Alert>{failure}</Alert>}
      <div className="flex min-h-0 flex-1">
        <div className="wb-pane">
          {columns ? <>
            {list.data && !all.length && !query && !project && <p className="px-5 pt-3 text-muted-foreground">
              新建卡片并移入「待办」，绑定项目的 Bot 将自动领取。
            </p>}
            {!matches.length && (query || project) && <div className="row px-5">
              暂无匹配任务 <Button variant="ghost" onClick={resetFilters}>重置筛选</Button>
            </div>}
            <BoardColumns rows={matches} {...actions} />
          </> : <section className="board-list">
            <div className="filters">
              <button aria-pressed={!status} onClick={() => filter('')}>全部 {counts.length}</button>
              {filters.map(([key, name]) => (
                <button key={key} aria-pressed={key === status} onClick={() => filter(key)}>
                  {name} {counts.filter(({ item }) => item.status === key).length}
                </button>
              ))}
            </div>
            {rows.map(row => data ?
              <BoardEntry key={row.item.id} row={row} {...actions} /> :
              <button key={row.item.id} id={'board-item-' + row.item.id} className="item"
                aria-pressed={taskId === row.item.id} onClick={() => choose(row.item)}>
                <b>{row.item.title}</b>
                <span>
                  <Badge tone={row.item.status}>{label(row.item.status)}</Badge>
                  {row.task?.current_stage !== row.item.status && <code className="ml-2">{row.task?.current_stage}</code>}
                </span>
              </button>)}
            {list.data && !all.length && <p className="wb-empty">暂无任务，点击「发起任务」创建。</p>}
            {!!all.length && !rows.length && <p className="wb-empty">暂无匹配任务 <Button variant="ghost" onClick={resetFilters}>重置筛选</Button></p>}
            {!list.data && !list.error && <small>正在加载任务…</small>}
          </section>}
        </div>
        {docked && itemId && <section className="wb-inspector board-inspector" aria-label={title} key={itemId}>
          <div className="wb-toolbar justify-between">
            <h2 className="text-sm">{title}</h2>
            <Button variant="ghost" size="icon" aria-label="关闭" onClick={closeDetail}><X /></Button>
          </div>
          {content}
        </section>}
      </div>
      <Sheet open={sheet} onOpenChange={open => { if (!open) closeDetail() }}>
        {sheet && <SheetContent className="sm:max-w-md" onCloseAutoFocus={event => {
          event.preventDefault()
          document.getElementById('board-item-' + itemId)?.focus()
        }}>
          <SheetTitle>{title}</SheetTitle>
          {content}
        </SheetContent>}
      </Sheet>
    </div>
  )
}

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Archive, ArrowDown, Bot, ChevronDown, CircleAlert, CodeXml, Copy, ExternalLink, Folder, FolderPlus, GitFork, Lightbulb, LoaderCircle, MessageSquare, PanelRight, Plus, Search, Send, Settings2, Trash2, X } from 'lucide-react'
import type { ChatSession, MainAgentRuntimeResponse, Task } from '@hitch/shared'
import { HttpError, type Client } from '../lib/client'
import { useDrafts } from '../lib/drafts'
import { connectionError, tokenFor } from '../lib/runtimes'
import { useResource } from '../lib/resource'
import { folder, label } from '../lib/format'
import { base, useSessions, type Block, type Row } from '../lib/sessions'
import { TaskDetail, type Detail as TaskData } from './tasks'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Textarea } from '../components/ui/textarea'
import { Dialog, DialogContent, DialogTitle } from '../components/ui/dialog'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/sheet'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Diff } from '../components/diff'
import { ProjectDirectory } from '../components/project-directory'
import { ContextMenu } from './board'

const status = { blocked: '待处理', working: '运行中', done: '已完成', idle: '空闲' }
const ideas = [
  [Lightbulb, '梳理思路', '帮我理清下面的想法，先问我最需要明确的问题：'],
  [CodeXml, '阅读代码', '请先阅读项目结构，梳理主要模块、入口和调用关系。'],
  [GitFork, '分配任务', '把下面的目标拆成可并行的任务，建议每个角色的职责和验收标准：'],
] as const

function Blocks({ updates, interrupted }: { updates: Block[]; interrupted?: boolean }) {
  let thought = ''
  const tools = new Map<string, Block>()
  for (const update of updates) {
    if (update.sessionUpdate === 'agent_thought_chunk' && !Array.isArray(update.content)) thought += update.content?.text ?? ''
    if (update.toolCallId) tools.set(update.toolCallId, { ...tools.get(update.toolCallId), ...update })
  }
  return <>
    {thought && <Collapsible><CollapsibleTrigger className="row">思考过程 <ChevronDown /></CollapsibleTrigger><CollapsibleContent><p>{thought}</p></CollapsibleContent></Collapsible>}
    {Array.from(tools, ([id, tool]) => <section key={id} className="my-1 rounded-lg border p-2">
      {tool.title ?? id} <Badge>{tool.status}</Badge>
      {Array.isArray(tool.content) && tool.content.map((part, index) => part.type === 'diff' && <Diff key={index}
        content={`--- ${part.path}\n+++ ${part.path}\n-${(part.oldText ?? '').replaceAll('\n', '\n-')}\n+${(part.newText ?? '').replaceAll('\n', '\n+')}`} />)}
    </section>)}
    {interrupted && <Badge>已中断</Badge>}
  </>
}

function Message({ text }: { text: string }) {
  const [notice, setNotice] = useState<{ index: number; text: string }>()
  return text.split(/```([^\n`]*\n[\s\S]*?)```/g).map((part, index) => {
    if (index % 2 === 0) return part && <p key={index}>{part}</p>
    const code = part.slice(part.indexOf('\n') + 1)
    return <pre key={index}><span className="row">{part.split('\n', 1)}
      <button className="row ml-auto" onClick={async () => {
        try { await navigator.clipboard.writeText(code); setNotice({ index, text: '已复制' }) }
        catch { setNotice({ index, text: '复制失败' }) }
      }}><Copy />{notice?.index === index ? notice.text : '复制'}</button>
    </span><code>{code}</code></pre>
  })
}

type StudioProps = {
  tasksChanged?(): void; workspaceRevision?: number
  tasks?: Pick<Task, 'id' | 'title' | 'status' | 'updated_at'>[]; openApprovals?(taskId: string): void
  client: Client; runtime: MainAgentRuntimeResponse; visible: boolean; openTask(id: string): void; logs(id: string): void
  rail: HTMLElement | null; heading: HTMLElement | null; fresh: number; onSelect(): void
}

export function Studio(props: StudioProps) {
  const { origin, pathname } = props.client.base
  const storageKey = 'hitch.studio.' + origin + pathname.replace(/\/+$/, '')
  return <StudioWorkspace key={storageKey} storageKey={storageKey} {...props} />
}

function StudioWorkspace({ client, runtime, visible, openTask, logs, rail, heading, fresh, onSelect,
  tasksChanged, workspaceRevision, tasks = [], openApprovals, storageKey }: StudioProps & { storageKey: string }) {
  const { selected, select, cwd, setCwd, drafts, draft, restore, warning } = useDrafts(storageKey)
  const restoredSession = useRef(selected)
  const [quick, pop] = useState('')
  const [editing, edit] = useState<'add' | 'change' | null>(null)
  const [creating, create] = useState(false)
  const pendingCreation = useRef<AbortController | null>(null)
  useEffect(() => () => pendingCreation.current?.abort(), [client])
  const selection = useRef(0)
  const lastFresh = useRef(fresh)
  const [title, setTitle] = useState('')
  const [role, setRole] = useState('')
  const [engine, setEngine] = useState('')
  const [search, find] = useState('')
  const [folded, fold] = useState<Record<string, boolean>>({})
  const [context, inspect] = useState(false)
  const [wide, setWide] = useState(window.innerWidth >= 1200)
  const input = useRef<HTMLTextAreaElement>(null)
  const [follow, setFollow] = useState(true)
  const end = useRef<HTMLDivElement>(null)
  const id = visible ? selected : quick
  const draftKey = id ? `session:${id}` : `new:${cwd}`
  const { rows, approvals, data, live, path, revision, error, fail, refresh, loadOlder, loading } =
    useSessions(client, id, tasksChanged, workspaceRevision)
  useEffect(() => {
    if (!visible || !restoredSession.current || (!rows.length && !error.detail.startsWith('HTTP 404 '))) return
    if (!selection.current && !rows.some(row => row.id === restoredSession.current)) select('')
    restoredSession.current = ''
  }, [visible, rows, error.detail])
  const current = rows.find(row => row.id === id)
  const busy = current?.attention_state === 'working' || current?.attention_state === 'blocked'
  const taskId = current?.promoted_task_id
  const task = useResource<TaskData>(client, visible && context && taskId ? '/api/tasks/' + encodeURIComponent(taskId) : null, revision)
  const projects = new Map<string, Row[]>()
  for (const row of rows) {
    const sessions = projects.get(row.cwd)
    if (sessions) sessions.push(row)
    else projects.set(row.cwd, [row])
  }
  const roles = runtime.roles ?? []
  const roleName = (key: string) => roles.find(item => item.id === key)?.name ?? key
  function start(directory: string) {
    selection.current++
    select(''); pop(''); inspect(false); fail('')
    setCwd(directory); setTitle(''); setRole(''); setEngine('')
    if (window.innerWidth >= 1024) input.current?.focus()
  }
  useEffect(() => {
    if (lastFresh.current !== fresh) start('')
    lastFresh.current = fresh
  }, [fresh])
  useEffect(() => {
    function resize() { setWide(window.innerWidth >= 1200) }
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])
  useEffect(() => {
    setFollow(true)
    if (visible && window.innerWidth >= 1024 && !editing) input.current?.focus()
  }, [visible, id, editing])

  const lastRead = useRef<ChatSession | null>(null)
  useEffect(() => {
    if (!data || !current || (!current.unread_count && current.attention_state !== 'done')) {
      lastRead.current = null
      return
    }
    const { session, signal } = data
    if (session.updated_at !== current.updated_at || session.unread_count !== current.unread_count) return
    const read = () => {
      if (document.hidden || signal.aborted) return
      const last = lastRead.current
      if (last?.id === session.id && last.updated_at === session.updated_at && last.unread_count === session.unread_count) return
      lastRead.current = session
      client.request(path + '/read', {}).then(() => {
        if (!signal.aborted) refresh()
      }).catch(cause => {
        if (lastRead.current === session) lastRead.current = null
        if (!signal.aborted) fail(connectionError(cause, client))
      })
    }
    read()
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [client, path, data?.signal, current?.updated_at, current?.unread_count, current?.attention_state])
  useEffect(() => {
    if (follow) end.current?.scrollIntoView?.({ block: 'nearest' })
  }, [follow, id, data?.messages.length, live, approvals.length])

  async function post(url: string, body: object) {
    fail('')
    try {
      await client.request(url, body)
      refresh()
    } catch (cause) { fail(connectionError(cause, client)) }
  }
  async function send(mode: 'queue' | 'steer') {
    const original = drafts[draftKey] ?? ''
    const text = original.trim()
    if (!text || (!id && pendingCreation.current)) return
    fail('')
    setFollow(true)
    let target = id
    if (!target) {
      const origin = selection.current
      const controller = new AbortController()
      pendingCreation.current = controller
      create(true)
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(client.timeout)])
        const session = await client.request<ChatSession>(base, {
          title: title || Array.from(text.split('\n')[0]!).slice(0, 30).join(''),
          roleId: role || undefined, cwd: cwd || undefined,
          ...(engine === 'pi' ? { driver: 'pi' } : engine && { driver: 'acp', cliPreset: engine.slice(4) }),
        }, signal)
        signal.throwIfAborted()
        target = session.id
        if (selection.current === origin) {
          select(target)
          find('')
        }
        refresh()
      } catch (cause) {
        if (!controller.signal.aborted) fail(connectionError(cause, client))
        return
      } finally {
        pendingCreation.current = null
        create(false)
      }
    }
    draft(old => ({ ...old, [draftKey]: '' }))
    try {
      await client.request(`${base}/${encodeURIComponent(target)}/prompt`, { text, mode }, AbortSignal.timeout(3600000))
      refresh()
    } catch (cause) {
      restore(`session:${target}`, original)
      fail(connectionError(cause, client))
    }
  }
  function choose(key: string) {
    selection.current++
    select(key); pop(''); fail(''); onSelect()
  }
  async function sessionMutation(row: Row, method: 'PATCH' | 'DELETE', body?: object) {
    fail('')
    try {
      const token = tokenFor(client.base.origin)
      const response = await fetch(new URL(client.base.origin + client.base.pathname.replace(/\/+$/, '') + base + '/' + encodeURIComponent(row.id)), {
        method,
        headers: { ...(token && { Authorization: 'Bearer ' + token }), ...(body && { 'Content-Type': 'application/json' }) },
        ...(body && { body: JSON.stringify(body) }),
      })
      if (!response.ok) throw new HttpError(response.status, await response.text())
      if (id === row.id && (method === 'DELETE' || body && 'archived' in body)) {
        selection.current++
        select(''); pop(''); inspect(false); onSelect()
      }
      refresh()
    } catch (cause) { fail(connectionError(cause, client)) }
  }
  async function copySessionId(id: string) {
    try { await navigator.clipboard.writeText(id) }
    catch (cause) { fail(connectionError(cause, client)) }
  }
  function sessionButton(row: Row, popup = false) {
    const working = row.attention_state === 'working'
    const updated = new Date(row.updated_at)
    const stamp = updated.toDateString() === new Date().toDateString()
      ? updated.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      : updated.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
    const Icon = working ? LoaderCircle : row.attention_state === 'blocked' ? CircleAlert : MessageSquare
    const open = () => popup ? pop(row.id) : choose(row.id)
    return <ContextMenu key={row.id} actions={[
      { label: '打开会话', icon: <ExternalLink />, onSelect: open },
      { label: '复制会话标识', icon: <Copy />, onSelect: () => { void copySessionId(row.id) } },
      { label: '归档会话', icon: <Archive />, onSelect: () => {
        if (window.confirm(`归档会话“${row.title}”？`)) void sessionMutation(row, 'PATCH', { archived: true })
      } },
      { label: '删除会话', icon: <Trash2 />, onSelect: () => {
        if (window.confirm(`删除会话“${row.title}”？此操作无法撤销。`)) void sessionMutation(row, 'DELETE')
      } },
    ]}>
      <button className="session row" aria-current={id === row.id ? 'page' : undefined}
        title={`${row.title} · ${roleName(row.role_id)} · ${status[row.attention_state]}\n${row.cwd}`}
        onClick={open}>
        <Icon aria-label={status[row.attention_state]} className={working ? 'animate-spin text-primary' : row.attention_state === 'blocked' ? 'text-destructive' : ''} />
        <span className="truncate">{row.title}</span>
        {drafts['session:' + row.id] && id !== row.id ? <small className="text-primary">草稿</small> :
          row.attention_state === 'idle' && !popup && <small title={updated.toLocaleString()}>{stamp}</small>}
        {row.unread_count > 0 && <Badge tone="running">{row.unread_count}</Badge>}
        {row.queued_count > 0 && <Badge>排队 {row.queued_count}</Badge>}
      </button>
    </ContextMenu>
  }
  const query = search.trim().toLowerCase()
  const matching = new Set(rows.filter(row => `${row.cwd} ${row.title} ${roleName(row.role_id)}`.toLowerCase().includes(query)))
  const attention = new Set(rows.filter(row => matching.has(row) && (row.attention_state === 'blocked' || row.unread_count > 0)))
  const pending = tasks.filter(item => ['failed', 'blocked', 'awaiting_approval'].includes(item.status)
    && item.title.toLowerCase().includes(query)).sort((a, b) => b.updated_at - a.updated_at)
  const list = <div className="history">
    <label className="row search"><Search />
      <input type="search" aria-label="搜索会话" aria-keyshortcuts="Control+K Meta+K" placeholder="搜索项目或对话" value={search}
        onChange={event => { find(event.target.value); fold({}) }} />
      {!search && <kbd className="desktop">{navigator.platform?.includes('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>}
    </label>
    <div className="project-list">
      {(attention.size > 0 || pending.length > 0) && <section aria-label="收件箱">
        <h3>待处理</h3>
        {Array.from(attention, row => sessionButton(row))}
        {pending.map(item => <button key={item.id} className="session row" title={item.title}
          onClick={() => item.status === 'awaiting_approval' && openApprovals ? openApprovals(item.id) : openTask(item.id)}>
          <CircleAlert /><span className="truncate">{item.title}</span><Badge tone={item.status}>{label(item.status)}</Badge>
        </button>)}
      </section>}
      <div className="row"><h3>项目</h3>
        <Button className="ml-auto" size="icon" variant="ghost" aria-label="添加项目" title="在其他目录新建对话" onClick={() => edit('add')}><FolderPlus /></Button>
      </div>
      {!matching.size && <small>{query ? '没有匹配的对话' : '发出第一条消息后，对话会按项目保存在这里。'}</small>}
      {Array.from(projects, ([directory, sessions]) => {
        const shown = sessions.filter(row => matching.has(row) && !attention.has(row))
        if (!shown.length && query) return null
        const name = folder(directory)
        const duplicate = [...projects.keys()].some(key => key !== directory && folder(key) === name)
        const open = !folded[directory]
        return <section key={directory}>
          <div className="row project">
            <button className="row" title={directory} aria-expanded={open} onClick={() => fold({ ...folded, [directory]: open })}>
              <ChevronDown /><Folder /><span className="truncate">{name}</span>{duplicate && <small className="truncate" dir="rtl">{directory.slice(0, -name.length - 1)}</small>}
            </button>
            <Button size="icon" variant="ghost" title="在项目中新建对话" aria-label={`在 ${directory} 新建对话`} onClick={() => { start(directory); onSelect() }}><Plus /></Button>
          </div>
          {open && shown.map(row => sessionButton(row))}
        </section>
      })}
    </div>
  </div>
  const tools = <>
    {current && <small className="desktop truncate" title={current.cwd}>{folder(current.cwd)} /</small>}
    <h1 className="truncate">{current?.title ?? (id ? '加载对话…' : title || '新对话')}</h1>
    {current && <Button size="icon" variant="ghost" title="会话上下文" aria-label="会话上下文" aria-pressed={context} onClick={() => inspect(!context)}><PanelRight /></Button>}
  </>
  const info = current && <div className="stack context-body">
    <div><small>项目目录</small><p>{current.cwd}</p></div>
    <div className="row"><Bot />{roleName(current.role_id)} · {current.cli_preset ?? 'Pi'}<Badge>{status[current.attention_state]}</Badge></div>
    {busy && data?.attachCommand && <code>{data.attachCommand}</code>}
    {live && <Blocks updates={live.updates} />}
    <h3>项目协作</h3>
    {projects.get(current.cwd)?.filter(row => row.id !== id).map(row => <button className="row" key={row.id} onClick={() => { choose(row.id); inspect(false) }}>
      <Badge>{roleName(row.role_id)}</Badge><span className="truncate">{row.title}</span><small>{status[row.attention_state]}</small>
    </button>)}
    <div className="row wrap">{roles.map(item => <Button key={item.id} variant="outline" onClick={() => { start(current.cwd); setRole(item.id) }}><Plus />{item.name}</Button>)}</div>
    <h3>关联任务</h3>
    {taskId ? <>
      <Button variant="outline" onClick={() => { inspect(false); openTask(taskId) }}>在看板中查看</Button>
      {task.error && <p role="alert">{task.error}</p>}
      {task.data?.task.id === taskId && <TaskDetail data={task.data} logs={key => { inspect(false); logs(key) }}
        openApprovals={openApprovals && (key => { inspect(false); openApprovals(key) })} />}
    </> : <Button variant="outline" onClick={() => post(path + '/promote', {})}>升格为任务</Button>}
  </div>
  const panel = <div className={'conversation' + (id ? '' : ' landing')}>
    {!visible && <div className="row"><strong className="truncate">{current?.title}</strong><Button className="ml-auto" variant="ghost" size="icon" aria-label="关闭快速对话" onClick={() => pop('')}><X /></Button></div>}
    {!id ? <div className="starter">
      <svg viewBox="0 0 200 90" aria-hidden="true">
        <path d="M7 63C32 82 77 76 71 53C67 38 44 46 50 61S88 80 106 55" fill="none" stroke="currentColor" strokeWidth="1.8" strokeDasharray="3 6" strokeLinecap="round" />
        <path fill="#38a57e" d="M77 31 151 6 98 40Z" />
        <path fill="#197457" d="M98 40 151 6 107 47 99 64Z" />
        <path fill="#78cfa8" d="M99 64 107 47 116 55Z" />
        <path fill="currentColor" d="M107 47 151 6 131 72Z" />
      </svg>
      <h2>今天想一起做什么？</h2>
    </div> : <>
      <div className="transcript" onScroll={event => {
        const box = event.currentTarget
        setFollow(box.scrollHeight - box.clientHeight - box.scrollTop < 64)
      }}>
        {data?.hasMore && <Button variant="ghost" disabled={loading} onClick={() => {
          setFollow(false)
          void loadOlder()
        }}>{loading ? '正在加载…' : '加载更早的消息'}</Button>}
      {data?.messages.map(message => <article key={message.id} className={message.role}>
          {message.role !== 'user' && <strong className="row"><Bot />{current && roleName(current.role_id)}</strong>}
          {message.blocks_json && <Blocks {...JSON.parse(message.blocks_json)} />}<Message text={message.content_md} /></article>)}
        {busy && <article><strong className="row"><LoaderCircle className="animate-spin" />{status[current.attention_state]} {live?.updates.findLast(item => item.title)?.title}</strong>
          {live && <><Blocks updates={live.updates} /><Message text={live.text} /></>}</article>}
        {approvals.filter(item => item.sessionId === id).map(item => <form className="stack rounded-lg border p-3" key={item.id} onSubmit={event => {
          event.preventDefault()
          const status = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
          if (status) void post(`/api/approvals/${encodeURIComponent(item.id)}/decide`, { status, decision_note: new FormData(event.currentTarget).get('note') })
        }}><p>{item.action_summary}</p><Input name="note" placeholder="审批意见（可选）" />
          <div className="row"><Button type="submit" value="approved">批准</Button><Button type="submit" variant="outline" value="rejected">驳回</Button></div></form>)}
        <div ref={end} />
      </div>
      {data?.queuedPrompts.map(item => <Button variant="secondary" key={item.id} onClick={() => post(path + '/queue', { promptId: item.id })}><span className="truncate">撤回 · {item.text}</span></Button>)}
    </>}
    {error.detail && <div className="row" role="alert">
      <span>读取会话失败 · {error.detail}</span>
      <Button size="sm" variant="outline" onClick={() => refresh()}>重试</Button>
    </div>}
    {error.message && <p role="alert">{error.message}</p>}
    {error.stream && <p role="status">实时连接中断 · {error.stream}</p>}
    {warning && <p role="alert">{warning}</p>}
    <div className="composer">
      {id && !follow && <Button className="jump-latest" variant="outline" size="icon" aria-label="回到最新消息"
        title="回到最新消息" onClick={() => setFollow(true)}><ArrowDown /></Button>}
      <Textarea borderless ref={input} aria-label="消息" readOnly={!id && creating} placeholder={busy ? '补充要求，或插队纠偏…' : '发消息给 Hitch，或描述一个开发任务…'}
        value={drafts[draftKey] ?? ''} onChange={event => {
          const text = event.target.value
          draft(old => ({ ...old, [draftKey]: text }))
        }}
        onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229) { event.preventDefault(); void send('queue') } }} />
      <div className="row controls">
        {!id ? <>
          <button className="row" disabled={creating} title={cwd || '选择项目目录和对话标题'} onClick={() => edit('change')}><Folder /><span className="truncate">{cwd ? folder(cwd) : '选择项目'}</span><ChevronDown /></button>
          <label className="row"><Bot /><span className="truncate">{role ? roleName(role) : '主 Agent'}</span><ChevronDown />
            <select aria-label="角色" value={role} onChange={event => setRole(event.target.value)}>
              <option value="">主 Agent</option>{roles.filter(item => item.id !== 'main').map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select>
          </label>
          <label className="row" title="本次对话引擎"><Settings2 />
            {engine ? <span className="truncate">{engine === 'pi' ? 'Pi' : engine.slice(4)}</span> : <span className="desktop">默认引擎</span>}
            <select aria-label="对话引擎" value={engine} onChange={event => setEngine(event.target.value)}><option value="">角色默认引擎</option><option value="pi">Pi</option>{runtime.presets.map(preset => <option key={preset} value={'acp:' + preset}>ACP · {preset}</option>)}</select>
          </label>
        </> : <>
        {current && <button className="row active-role" title={`${current.cwd} · ${current.cli_preset ?? 'Pi'}`} onClick={() => { if (!visible) choose(id); inspect(true) }}>
          <Bot /><span>{roleName(current.role_id)}<span className="max-sm:hidden"> · {current.cli_preset ?? 'Pi'}</span></span>
        </button>}
        {data?.models && <select aria-label="Model" disabled={busy} value={data.models.currentModelId} onChange={event => post(path + '/config', { modelId: event.target.value })}>
          {data.models.availableModels.map(model => <option key={model.modelId} value={model.modelId}>{model.name}</option>)}
        </select>}
        {data?.modes && <select aria-label="Mode" disabled={busy} value={data.modes.currentModeId} onChange={event => post(path + '/config', { modeId: event.target.value })}>
          {data.modes.availableModes.map(mode => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
        </select>}
        </>}
        <div className="ml-auto" />
        {busy && <><Button size="sm" variant="ghost" onClick={() => send('steer')}>插队纠偏</Button><Button size="sm" variant="outline" onClick={() => post(path + '/cancel', {})}>停止</Button></>}
        <Button className="send" size="icon" disabled={(!id && creating) || !drafts[draftKey]?.trim()} aria-label={busy ? '排队跟进' : '发送'} title={busy ? '排队跟进' : '发送 (Enter)'} onClick={() => send('queue')}>
          {!id && creating ? <LoaderCircle className="animate-spin" /> : <Send />}
        </Button>
      </div>
    </div>
    {!id && <div className="ideas row">{ideas.map(([Icon, name, text]) => <button key={name} className="row" disabled={creating} onClick={() => {
      draft(old => ({ ...old, [draftKey]: [old[draftKey], text].filter(Boolean).join('\n') })); input.current?.focus()
    }}><Icon />{name}</button>)}</div>}
  </div>
  return <>
    {rail && createPortal(list, rail)}
    {visible && heading && createPortal(tools, heading)}
    {visible ? <div className="studio">
      {panel}
      {wide ? context && current && <aside className="inspector">
        <div className="row"><h2>会话上下文</h2><Button className="ml-auto" size="icon" variant="ghost" aria-label="关闭上下文" onClick={() => inspect(false)}><X /></Button></div>
        {info}
      </aside> : <Sheet open={context && !!current} onOpenChange={inspect}>
        <SheetContent><SheetTitle>会话上下文</SheetTitle>{info}</SheetContent>
      </Sheet>}
    </div> : <div className="quick">
      {quick && panel}
      <div aria-label="Quick-Chat" className="row overflow-auto bg-card">{rows.filter(row => row.attention_state !== 'idle').map(row => sessionButton(row, true))}</div>
    </div>}
    <Dialog open={!!editing} onOpenChange={() => edit(null)}><DialogContent><DialogTitle>{editing === 'add' ? '添加项目' : '选择项目'}</DialogTitle>
      <form className="stack" onSubmit={event => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        const directory = String(form.get('cwd')).trim()
        if (editing === 'add') {
          start(directory)
          onSelect()
        } else {
          selection.current++
          const key = `new:${directory}`
          if (drafts[draftKey] && !drafts[key]) draft({ ...drafts, [draftKey]: '', [key]: drafts[draftKey] })
          setCwd(directory)
        }
        setTitle(String(form.get('title')).trim())
        edit(null)
      }}>
        <ProjectDirectory client={client} list="projects" directory={editing === 'add' ? '' : cwd} />
        <datalist id="projects">{[...projects.keys()].map(directory => <option key={directory} value={directory} />)}</datalist>
        <small>使用当前服务所在设备上的目录，发送后保存对话。</small>
        <label>对话标题<Input name="title" defaultValue={editing === 'add' ? '' : title} placeholder="默认使用第一条消息" /></label>
        <Button type="submit">确定</Button>
      </form></DialogContent></Dialog>
  </>
}

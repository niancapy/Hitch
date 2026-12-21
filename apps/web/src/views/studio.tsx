import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Archive, ArrowDown, Bot, ChevronDown, CircleAlert, CodeXml, Copy, ExternalLink, Folder, FolderPlus, GitFork, Inbox, Lightbulb, ListPlus, LoaderCircle, PanelRight, Plus, Search, Send, Settings2, Trash2, Wrench, X } from 'lucide-react'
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
import './studio.css'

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
    {thought && <Collapsible className="studio-thought">
      <CollapsibleTrigger className="row">思考过程 <ChevronDown /></CollapsibleTrigger>
      <CollapsibleContent><p className="whitespace-pre-wrap">{thought}</p></CollapsibleContent>
    </Collapsible>}
    {Array.from(tools, ([id, tool]) => <section key={id} className="my-1">
      <div className="studio-tool"><Wrench /><span>{tool.title ?? id}</span>
        {tool.status && <Badge tone={tool.status}>{label(tool.status)}</Badge>}
      </div>
      {Array.isArray(tool.content) && tool.content.map((part, index) => part.type === 'diff' && <Diff key={index}
        content={`--- ${part.path}\n+++ ${part.path}\n-${(part.oldText ?? '').replaceAll('\n', '\n-')}\n+${(part.newText ?? '').replaceAll('\n', '\n+')}`} />)}
    </section>)}
    {interrupted && <Badge>已中断</Badge>}
  </>
}

function Message({ text }: { text: string }) {
  const [notice, setNotice] = useState<{ index: number; text: string }>()
  return text.split(/(?:\r?\n){0,2}```([^\n`]*\n[\s\S]*?)```(?:\r?\n){0,2}/g).map((part, index) => {
    if (index % 2 === 0) return part && <p key={index}>{part}</p>
    const code = part.slice(part.indexOf('\n') + 1)
    return <div key={index} className="studio-code"><div className="row">
      <span className="truncate">{part.split('\n', 1)}</span>
      <Button size="sm" variant="ghost" className="ml-auto" aria-live="polite" onClick={async () => {
        try { await navigator.clipboard.writeText(code); setNotice({ index, text: '已复制' }) }
        catch { setNotice({ index, text: '复制失败' }) }
      }}><Copy />{notice?.index === index ? notice.text : '复制'}</Button>
    </div><pre><code>{code}</code></pre></div>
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
  const workspace = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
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
    if (!visible || typeof ResizeObserver === 'undefined') return
    // Keep at least 640px for the conversation beside the 360px inspector.
    const observer = new ResizeObserver(([entry]) => setWide(entry!.contentRect.width >= 1000))
    observer.observe(workspace.current!)
    return () => observer.disconnect()
  }, [visible])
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
    const updated = new Date(row.updated_at)
    const stamp = updated.toDateString() === new Date().toDateString()
      ? updated.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
      : updated.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
    const unread = row.unread_count > 0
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
      <button className="wb-list-row studio-session" aria-current={id === row.id ? 'page' : undefined}
        title={`${row.title} · ${roleName(row.role_id)} · ${status[row.attention_state]}\n${row.cwd}`}
        onClick={open}>
        <i className="dot shrink-0" role="img" aria-label={status[row.attention_state]}
          data-state={row.attention_state} data-unread={unread} />
        <span className="flex-1 truncate">{row.title}</span>
        {drafts['session:' + row.id] && id !== row.id && <small className="text-primary">草稿</small>}
        {row.queued_count > 0 && <small>排队 {row.queued_count}</small>}
        {!popup && <time title={updated.toLocaleString()}>{stamp}</time>}
        {unread && <span className="studio-unread" aria-label={row.unread_count + ' 条未读'}>{row.unread_count}</span>}
      </button>
    </ContextMenu>
  }
  const query = search.trim().toLowerCase()
  const matching = new Set(rows.filter(row => `${row.cwd} ${row.title} ${roleName(row.role_id)}`.toLowerCase().includes(query)))
  const attention = new Set(rows.filter(row => matching.has(row) && (row.attention_state === 'blocked' || row.unread_count > 0)))
  const pending = tasks.filter(item => ['failed', 'blocked', 'awaiting_approval'].includes(item.status)
    && item.title.toLowerCase().includes(query)).sort((a, b) => b.updated_at - a.updated_at)
  const quickRows = rows.filter(row => row.attention_state !== 'idle' || row.unread_count > 0)
  const list = <div className="history studio-history">
    <label className="row search"><Search />
      <input type="search" aria-label="搜索会话" aria-keyshortcuts="Control+K Meta+K" placeholder="搜索项目或对话" value={search}
        onChange={event => { find(event.target.value); fold({}) }} />
      {!search && <kbd className="desktop">{navigator.platform?.includes('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>}
    </label>
    <div className="wb-toolbar">
      <Button variant="ghost" size="sm" aria-label="添加项目" title="在其他目录新建对话" onClick={() => edit('add')}><FolderPlus />项目</Button>
      <Button variant="ghost" size="sm" aria-label="新建对话" onClick={() => { start(''); onSelect() }}><Plus />新对话</Button>
    </div>
    <div className="project-list">
      {(attention.size > 0 || pending.length > 0) && <section aria-label="收件箱">
        <h3 className="wb-section-label row"><Inbox />待处理</h3>
        {Array.from(attention, row => sessionButton(row))}
        {pending.map(item => <button key={item.id} className="wb-list-row" title={item.title}
          onClick={() => item.status === 'awaiting_approval' && openApprovals ? openApprovals(item.id) : openTask(item.id)}>
          <i className={item.status === 'failed' ? 'dot text-destructive' : 'dot text-warning'} />
          <span className="flex-1 truncate">{item.title}</span><small>{label(item.status)}</small>
        </button>)}
      </section>}
      {!matching.size && <small>{query ? '没有匹配的对话' : '发出第一条消息后，对话会按项目保存在这里。'}</small>}
      {Array.from(projects, ([directory, sessions]) => {
        const shown = sessions.filter(row => matching.has(row) && !attention.has(row))
        if (!shown.length && query) return null
        const name = folder(directory)
        const duplicate = [...projects.keys()].some(key => key !== directory && folder(key) === name)
        const open = !folded[directory]
        return <section className="studio-project" key={directory}>
          <div className="row project">
            <button className="wb-list-row" title={directory} aria-expanded={open} onClick={() => fold({ ...folded, [directory]: open })}>
              <ChevronDown /><Folder /><span className="truncate">{name}</span>
              {duplicate && <small className="truncate" dir="rtl"><bdi>{directory.replace(/[/\\]+$/, '').slice(0, -name.length - 1)}</bdi></small>}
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
  const info = current && <div className="wb-pane stack studio-context">
    <div><small>项目目录</small><p>{current.cwd}</p></div>
    <div className="row"><Bot />{roleName(current.role_id)} · {current.cli_preset ?? 'Pi'}
      <Badge tone={current.attention_state === 'working' ? 'running' : current.attention_state}>{status[current.attention_state]}</Badge>
    </div>
    {busy && data?.attachCommand && <code>{data.attachCommand}</code>}
    {live && <Blocks updates={live.updates} />}
    <h3>项目协作</h3>
    {projects.get(current.cwd)?.filter(row => row.id !== id).map(row => <button className="wb-list-row" key={row.id} onClick={() => { choose(row.id); inspect(false) }}>
      <Badge>{roleName(row.role_id)}</Badge><span className="truncate">{row.title}</span><small>{status[row.attention_state]}</small>
    </button>)}
    <div className="row wrap">{roles.map(item => <Button key={item.id} size="sm" className="max-w-full" variant="outline" onClick={() => { start(current.cwd); setRole(item.id) }}><Plus /><span className="truncate">{item.name}</span></Button>)}</div>
    <h3>关联任务</h3>
    {taskId ? <>
      <Button variant="outline" onClick={() => { inspect(false); openTask(taskId) }}>在看板中查看</Button>
      {task.error && <p role="alert">{task.error}</p>}
      {task.data?.task.id === taskId && <TaskDetail data={task.data} logs={key => { inspect(false); logs(key) }}
        openApprovals={openApprovals && (key => { inspect(false); openApprovals(key) })} />}
    </> : <Button variant="outline" onClick={() => post(path + '/promote', {})}>升格为任务</Button>}
  </div>
  const panel = <div className="conversation studio-chat">
    {!visible && <div className="wb-toolbar"><strong className="truncate">{current?.title}</strong><Button className="ml-auto" variant="ghost" size="icon" aria-label="关闭快速对话" onClick={() => pop('')}><X /></Button></div>}
    {!id ? <div className="wb-empty">
      <h2 className="text-foreground">{title || '今天想一起做什么？'}</h2>
      <p>{cwd || '直接发送消息，或在输入框中选择项目目录。'}</p>
      <div className="row wrap mt-2 justify-center">{ideas.map(([Icon, name, text]) =>
        <Button key={name} variant="outline" size="sm" disabled={creating} onClick={() => {
          draft(old => ({ ...old, [draftKey]: [old[draftKey], text].filter(Boolean).join('\n') }))
          input.current?.focus()
        }}><Icon />{name}</Button>)}</div>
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
        {busy && <article><strong className="row">
          {current.attention_state === 'blocked' ? <CircleAlert className="text-warning" /> : <LoaderCircle className="animate-spin text-running" />}
          {status[current.attention_state]} {live?.updates.findLast(item => item.title)?.title}</strong>
          {live && <><Blocks updates={live.updates} /><Message text={live.text} /></>}</article>}
        {approvals.filter(item => item.sessionId === id).map(item => <form className="stack rounded-lg border p-3" key={item.id} onSubmit={event => {
          event.preventDefault()
          const status = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
          if (status) void post(`/api/approvals/${encodeURIComponent(item.id)}/decide`, { status, decision_note: new FormData(event.currentTarget).get('note') })
        }}><p>{item.action_summary}</p><Input name="note" placeholder="审批意见（可选）" />
          <div className="row"><Button type="submit" value="approved">批准</Button><Button type="submit" variant="outline" value="rejected">驳回</Button></div></form>)}
        <div ref={end} />
      </div>
      {!!data?.queuedPrompts.length && <div className="grid max-h-24 gap-1 overflow-auto">
        {data.queuedPrompts.map(item => <Button size="sm" variant="secondary" key={item.id} onClick={() => post(path + '/queue', { promptId: item.id })}><span className="truncate">撤回 · {item.text}</span></Button>)}
      </div>}
    </>}
    {error.detail && <div className="row" role="alert">
      <span>读取会话失败 · {error.detail}</span>
      <Button size="sm" variant="outline" onClick={() => refresh()}>重试</Button>
    </div>}
    {error.message && <p role="alert">{error.message}</p>}
    {error.stream && <p role="status">实时连接中断 · {error.stream}</p>}
    {warning && <p role="alert">{warning}</p>}
    <div className="composer shrink-0">
      {id && !follow && <Button className="jump-latest" variant="outline" size="icon" aria-label="回到最新消息"
        title="回到最新消息" onClick={() => setFollow(true)}><ArrowDown /></Button>}
      <Textarea borderless className="min-h-10" ref={input} aria-label="消息" readOnly={!id && creating} placeholder={busy ? '补充要求，或插队纠偏…' : '发消息给 Hitch，或描述一个开发任务…'}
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
          <Bot /><span className="truncate">{roleName(current.role_id)}<span className="max-sm:hidden"> · {current.cli_preset ?? 'Pi'}</span></span>
        </button>}
        {data?.models && <select aria-label="Model" disabled={busy} value={data.models.currentModelId} onChange={event => post(path + '/config', { modelId: event.target.value })}>
          {data.models.availableModels.map(model => <option key={model.modelId} value={model.modelId}>{model.name}</option>)}
        </select>}
        {data?.modes && <select aria-label="Mode" disabled={busy} value={data.modes.currentModeId} onChange={event => post(path + '/config', { modeId: event.target.value })}>
          {data.modes.availableModes.map(mode => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
        </select>}
        </>}
        <div className="ml-auto flex items-center gap-1">
          {busy && <>
            <Button size="sm" variant="ghost" disabled={!drafts[draftKey]?.trim()} onClick={() => send('steer')}>插队纠偏</Button>
            <Button size="sm" variant="outline" className="text-destructive" onClick={() => post(path + '/cancel', {})}>停止</Button>
          </>}
          <Button className="send" size="icon" disabled={(!id && creating) || !drafts[draftKey]?.trim()} aria-label={busy ? '排队跟进' : '发送'} title={busy ? '排队跟进' : '发送 (Enter)'} onClick={() => send('queue')}>
            {!id && creating ? <LoaderCircle className="animate-spin" /> : busy ? <ListPlus /> : <Send />}
          </Button>
        </div>
      </div>
    </div>
  </div>
  return <>
    {rail && createPortal(list, rail)}
    {visible && heading && createPortal(tools, heading)}
    {visible ? <div className="studio" ref={workspace}>
      {panel}
      {wide ? context && current && <aside className="wb-inspector studio-inspector" aria-label="会话上下文">
        <div className="wb-toolbar"><h2>会话上下文</h2><Button className="ml-auto" size="icon" variant="ghost" aria-label="关闭上下文" onClick={() => inspect(false)}><X /></Button></div>
        {info}
      </aside> : <Sheet open={context && !!current} onOpenChange={inspect}>
        <SheetContent className="wb-inspector studio-inspector"><SheetTitle className="wb-toolbar">会话上下文</SheetTitle>{info}</SheetContent>
      </Sheet>}
    </div> : (quick || quickRows.length > 0) && <div className="studio-quick">
      {quick && panel}
      <div aria-label="Quick-Chat" className="row overflow-auto">{quickRows.map(row => sessionButton(row, true))}</div>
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

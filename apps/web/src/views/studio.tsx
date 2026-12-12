import { useEffect, useRef, useState } from 'react'
import type { AcpSessionModelState, AcpSessionModeState, ChatMessage, ChatSession, MainAgentRuntimeResponse, QueuedPrompt } from '@hitch/shared'
import type { Client } from '../lib/client'
import { connectionError } from '../lib/runtimes'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Input } from '../components/ui/input'
import { Textarea } from '../components/ui/textarea'
import { Dialog, DialogContent, DialogTitle } from '../components/ui/dialog'
import { Sheet, SheetContent, SheetTitle } from '../components/ui/sheet'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Diff } from '../components/diff'

const base = '/api/main-agent/sessions'
const dots = { blocked: '🔴', working: '🟡', done: '🔵', idle: '🟢' }
type Row = Omit<ChatSession, 'queued_prompts_json'> & { queued_count: number }
type Detail = { session: ChatSession; queuedPrompts: QueuedPrompt[]; messages: ChatMessage[]; models?: AcpSessionModelState; modes?: AcpSessionModeState; attachCommand?: string }
type Approval = { sessionId?: string; id: string; action_summary: string }
type Block = { sessionUpdate: string; title?: string; toolCallId?: string; status?: string; content?: { text?: string } | { type: string; oldText?: string; newText?: string; path?: string }[] }
type Stream = { text: string; updates: Block[] }

function Blocks({ updates, interrupted }: { updates: Block[]; interrupted?: boolean }) {
  let thought = ''
  const tools = new Map<string, Block>()
  for (const update of updates) {
    if (update.sessionUpdate === 'agent_thought_chunk' && !Array.isArray(update.content)) thought += update.content?.text ?? ''
    if (update.toolCallId) tools.set(update.toolCallId, { ...tools.get(update.toolCallId), ...update })
  }
  return <>
    {thought && <Collapsible><CollapsibleTrigger>思考过程 ▾</CollapsibleTrigger><CollapsibleContent><p>{thought}</p></CollapsibleContent></Collapsible>}
    {Array.from(tools, ([id, tool]) => <section key={id} className="my-1 rounded-lg border p-2">
      {tool.title ?? id} <Badge>{tool.status}</Badge>
      {Array.isArray(tool.content) && tool.content.map((part, index) => part.type === 'diff' && <Diff key={index}
        content={`--- ${part.path}\n+++ ${part.path}\n-${(part.oldText ?? '').replaceAll('\n', '\n-')}\n+${(part.newText ?? '').replaceAll('\n', '\n+')}`} />)}
    </section>)}
    {interrupted && <Badge>已中断</Badge>}
  </>
}

export function Studio({ client, runtime, visible, openTask }: {
  client: Client; runtime: MainAgentRuntimeResponse; visible: boolean; openTask(id: string): void
}) {
  const [rows, setRows] = useState<Row[]>([])
  const [selected, select] = useState('')
  const [quick, pop] = useState('')
  const [sheet, showSheet] = useState(false)
  const [creating, create] = useState(false)
  const [drafts, draft] = useState<Record<string, string>>({})
  const [detail, show] = useState<Detail>()
  const [approvals, review] = useState<Approval[]>([])
  const [error, fail] = useState('')
  const [revision, revise] = useState(0)
  const refresh = () => revise(value => value + 1)
  const [streams, stream] = useState<Record<string, Stream>>({})
  const end = useRef<HTMLDivElement>(null)
  const id = visible ? selected || rows[0]?.id || '' : quick
  const path = `${base}/${encodeURIComponent(id)}`
  const data = detail?.session.id === id ? detail : undefined
  const current = rows.find(row => row.id === id)
  const busy = current?.attention_state === 'working' || current?.attention_state === 'blocked'
  const live = streams[id]

  useEffect(() => {
    const ctrl = new AbortController()
    let retry: number
    async function connect() {
      try {
        for await (const event of client.events('', 'live', ctrl.signal, undefined, refresh)) {
          if (!/^(chat_session_|approval_)/.test(event.event)) continue
          const payload = JSON.parse(JSON.parse(event.data).payload_json)
          const key = payload.sessionId
          if (!key) continue
          if (payload.update || payload.text !== undefined) {
            stream(previous => {
              const old = previous[key] ?? { text: '', updates: [] }
              return { ...previous, [key]: { text: old.text + (payload.text ?? ''), updates: payload.update ? [...old.updates, payload.update] : old.updates } }
            })
          } else {
            if (['idle', 'done'].includes(payload.attention_state)) stream(previous => {
              const next = { ...previous }; delete next[key]; return next
            })
            if (payload.message) fail(payload.message)
            refresh()
          }
        }
      } catch (cause) { if (!ctrl.signal.aborted) fail(connectionError(cause, client)) }
      if (!ctrl.signal.aborted) retry = window.setTimeout(connect, 2000)
    }
    void connect()
    return () => { ctrl.abort(); clearTimeout(retry) }
  }, [client])

  useEffect(() => {
    const ctrl = new AbortController()
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(client.timeout)])
    const report = (cause: unknown) => { if (!ctrl.signal.aborted) fail(connectionError(cause, client)) }
    client.request<Row[]>(base, undefined, signal).then(list => {
      if (signal.aborted) return
      setRows(list)
      select(old => list.some(row => row.id === old) ? old : list[0]?.id ?? '')
    }).catch(report)
    if (id) client.request<Detail>(path, undefined, signal).then(result => { if (!signal.aborted) show(result) }).catch(report)
    if (id) client.request<Approval[]>('/api/approvals', undefined, signal).then(list => { if (!signal.aborted) review(list) }).catch(report)
    return () => ctrl.abort()
  }, [client, id, path, revision])

  useEffect(() => {
    if (!current?.unread_count && current?.attention_state !== 'done') return
    const read = () => {
      if (!document.hidden) client.request(path + '/read', {}).then(refresh).catch(cause => fail(connectionError(cause, client)))
    }
    read()
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [client, path, current?.attention_state, current?.unread_count])
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'nearest' }) }, [id, data?.messages.length, live, approvals.length])

  async function post(url: string, body: object, prompt = false) {
    fail('')
    try {
      const result = await client.request<{ id?: string }>(url, body, prompt ? AbortSignal.timeout(3600000) : undefined)
      if (url === base && result.id) { select(result.id); create(false); showSheet(false) }
      refresh()
    } catch (cause) {
      if (prompt) draft(old => ({ ...old, [id]: [String((body as { text: string }).text), old[id]].filter(Boolean).join('\n') }))
      fail(connectionError(cause, client))
    }
  }
  function send(mode: 'queue' | 'steer') {
    const text = drafts[id]?.trim()
    if (!text) return
    draft(old => ({ ...old, [id]: '' }))
    void post(path + '/prompt', { text, mode }, true)
  }
  function sessionButton(row: Row) {
    const working = row.attention_state === 'working'
    return <Button key={row.id} variant={id === row.id ? 'secondary' : 'outline'}
      className="max-w-full justify-start" onClick={() => { if (visible) select(row.id); else pop(row.id); showSheet(false) }}>
      <span className={working ? 'animate-pulse' : ''} aria-label={row.attention_state}>{dots[row.attention_state]}</span>
      <span className="truncate">{row.title} {working && streams[row.id]?.updates.findLast(item => item.title)?.title}</span>
      {row.unread_count > 0 && <Badge tone="running">{row.unread_count}</Badge>}
      {row.queued_count > 0 && <Badge>排队 {row.queued_count}</Badge>}
    </Button>
  }
  const list = <div className="grid gap-2 p-2">
    <Button onClick={() => { showSheet(false); create(true) }}>+ 新建对话</Button>
    {rows.some(row => row.attention_state === 'blocked') && <strong className="text-red-500">Needs You</strong>}
    {rows.filter(row => row.attention_state === 'blocked').map(sessionButton)}
    <small>会话</small>{rows.filter(row => row.attention_state !== 'blocked').map(sessionButton)}
  </div>
  const taskId = current?.promoted_task_id
  const panel = <div className="chat flex-1">
    <div className="row flex-wrap py-2">
      {visible ? <Button className="md:hidden" onClick={() => showSheet(true)}>会话列表</Button> : <Button onClick={() => pop('')}>关闭</Button>}
      {current && <><Badge>{current.role_id} · {current.cli_preset ?? 'Pi'}</Badge><small className="truncate" title={current.cwd}>{current.cwd}</small>
        {data?.models && <select aria-label="Model" disabled={busy} value={data.models.currentModelId} onChange={event => post(path + '/config', { modelId: event.target.value })}>
          {data.models.availableModels.map(model => <option key={model.modelId} value={model.modelId}>{model.name}</option>)}
        </select>}
        {data?.modes && <select aria-label="Mode" disabled={busy} value={data.modes.currentModeId} onChange={event => post(path + '/config', { modeId: event.target.value })}>
          {data.modes.availableModes.map(mode => <option key={mode.id} value={mode.id}>{mode.name}</option>)}
        </select>}
        {taskId ? <button onClick={() => { pop(''); openTask(taskId) }}><Badge>任务 ↗ {taskId}</Badge></button> :
          <Button variant="outline" onClick={() => post(path + '/promote', {})}>升格为任务</Button>}
        {busy && data?.attachCommand && <code>{data.attachCommand}</code>}
      </>}
    </div>
    {error && <p role="alert">{error}</p>}
    {!id ? <div className="welcome"><Button onClick={() => create(true)}>开始新对话</Button></div> : <>
      <div className="transcript">
        {data?.messages.map(message => <article key={message.id}><strong>{message.role === 'user' ? '你' : current?.role_id}</strong>
          {message.blocks_json && <Blocks {...JSON.parse(message.blocks_json)} />}<p>{message.content_md}</p></article>)}
        {busy && live && <article><Blocks updates={live.updates} /><p>{live.text}</p></article>}
        {approvals.filter(item => item.sessionId === id).map(item => <form className="rounded-lg border p-3" key={item.id} onSubmit={event => {
          event.preventDefault()
          const status = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value')
          if (status) void post(`/api/approvals/${encodeURIComponent(item.id)}/decide`, { status, decision_note: new FormData(event.currentTarget).get('note') })
        }}><p>{item.action_summary}</p><Input name="note" placeholder="审批意见（可选）" />
          <Button type="submit" value="approved">批准</Button><Button type="submit" variant="outline" value="rejected">驳回</Button></form>)}
        <div ref={end} />
      </div>
      {data?.queuedPrompts.map(item => <Button variant="secondary" key={item.id} onClick={() => post(path + '/queue', { promptId: item.id })}><span className="truncate">撤回 · {item.text}</span></Button>)}
      <div className="composer">
        <Textarea aria-label="消息" value={drafts[id] ?? ''} onChange={event => draft({ ...drafts, [id]: event.target.value })}
          onKeyDown={event => { if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send('queue') } }} />
        <div className="row"><Button onClick={() => send('queue')}>{busy ? '排队跟进' : '发送'}</Button>
          {busy && <><Button variant="outline" onClick={() => send('steer')}>插队纠偏</Button><Button variant="outline" onClick={() => post(path + '/cancel', {})}>停止</Button></>}
        </div>
      </div>
    </>}
  </div>
  if (!visible) return <div className="fixed right-3 bottom-3 z-40 max-w-[94vw]">
    {quick && <div className="ml-auto h-[65vh] w-[440px] max-w-[94vw] rounded-xl border bg-card shadow-xl">{panel}</div>}
    <div aria-label="Quick-Chat" className="row overflow-auto bg-card">{rows.filter(row => row.attention_state !== 'idle').map(sessionButton)}</div>
  </div>
  return <div className="flex h-full">
    <section className="hidden w-56 overflow-auto border-r md:block">{list}</section>
    <Sheet open={sheet} onOpenChange={showSheet}><SheetContent><SheetTitle>对话</SheetTitle>{list}</SheetContent></Sheet>
    {panel}
    <Dialog open={creating} onOpenChange={create}><DialogContent><DialogTitle>新建对话</DialogTitle>
      <form className="grid gap-3" onSubmit={event => {
        event.preventDefault()
        const form = new FormData(event.currentTarget)
        const engine = form.get('engine')
        void post(base, { roleId: form.get('roleId'), cwd: form.get('cwd') || undefined, title: form.get('title') || undefined,
          ...(engine === 'pi' ? { driver: 'pi' } : engine && { driver: 'acp', cliPreset: String(engine).slice(4) }) })
      }}>
        <Input name="title" placeholder="标题（可选）" />
        <select name="roleId" aria-label="Role" defaultValue="main">{runtime.roles?.map(role => <option key={role.id} value={role.id}>{role.name} · {role.id}</option>)}</select>
        <select name="engine" aria-label="引擎"><option value="">角色默认引擎</option><option value="pi">Pi</option>{runtime.presets.map(preset => <option key={preset} value={'acp:' + preset}>ACP · {preset}</option>)}</select>
        <Input name="cwd" placeholder="项目目录（绝对路径）" />{error && <p role="alert">{error}</p>}<Button type="submit">创建</Button>
      </form></DialogContent></Dialog>
  </div>
}

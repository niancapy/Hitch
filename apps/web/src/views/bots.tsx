import { useEffect, useId, useState, type FormEvent } from 'react'
import { BoardCardInputSchema, BotInputSchema, type BoardCard, type BoardCardInput, type BoardData, type Bot, type BotInput } from '@hitch/shared'
import { Bot as BotIcon, Pencil, Plus } from 'lucide-react'
import { ProjectDirectory } from '../components/project-directory'
import { Alert } from '../components/ui/alert'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogTitle, DialogTrigger } from '../components/ui/dialog'
import { Input } from '../components/ui/input'
import { Textarea } from '../components/ui/textarea'
import { HttpError, type Client } from '../lib/client'
import { useResource } from '../lib/resource'
import { connectionError, isSshWorkspace } from '../lib/runtimes'
import { base, type Row } from '../lib/sessions'

type BoardProps = { client: Client; data: BoardData }
const dialog = 'w-[min(520px,94vw)] p-4 sm:p-6 max-lg:[&_input:not([type])]:h-11'
const select = 'h-9 w-full min-w-0 rounded-md border border-input bg-background px-2 max-lg:h-11'
const check = 'size-4 shrink-0 accent-primary'

function useProjects(client: Client, data: BoardData) {
  const sessions = useResource<Row[]>(client, base)
  return [...new Set([
    ...data.bots.flatMap(bot => bot.projects),
    ...data.cards.map(card => card.repo_path),
    ...(sessions.data ?? []).map(session => session.cwd),
  ].filter(Boolean))]
}

export function BotManager({ client, data, changed }: BoardProps & { changed: () => void }) {
  const [open, setOpen] = useState(false)
  const [editing, edit] = useState<Bot | 'new' | null>(null)
  const [saving, setSaving] = useState(false)
  return <Dialog open={open} onOpenChange={value => {
    if (saving) return
    edit(null)
    setOpen(value)
  }}>
    <DialogTrigger asChild><Button variant="outline"><BotIcon />Bot 管理</Button></DialogTrigger>
    <DialogContent className={dialog}>
      <DialogTitle>{!editing ? 'Bot 管理' : editing === 'new' ? '新建 Bot' : '编辑 Bot'}</DialogTitle>
      {editing ? <BotEditor client={client} data={data} bot={editing === 'new' ? undefined : editing}
        saving={saving} setSaving={setSaving} cancel={() => edit(null)} changed={changed} /> : <>
        {data.bots.length === 0 && <p className="mb-5 text-muted-foreground">创建 Bot，绑定项目后自动领取待办卡片。</p>}
        <ul className="mb-4 divide-y divide-border">
          {data.bots.map(bot => {
            const working = data.cards.some(card => card.bot_id === bot.id && card.status === 'in_progress')
            const role = data.roles.find(item => item.id === bot.role_id)
            return <li key={bot.id}>
              <button className="flex w-full items-center gap-3 rounded-md px-2 py-3 text-left hover:bg-muted"
                aria-label={'编辑 ' + bot.name} onClick={() => edit(bot)}>
                <span className="min-w-0 flex-1">
                  <b className="block truncate">{bot.name}</b>
                  <small className="block truncate">{role?.name ?? bot.role_id} · {bot.projects.length} 个项目</small>
                </span>
                {working && <Badge tone="running">工作中</Badge>}
                {!bot.enabled ? <Badge tone="paused">已暂停</Badge> : !working && <Badge tone="online">待命</Badge>}
                <Pencil className="text-muted-foreground" />
              </button>
            </li>
          })}
        </ul>
        <DialogFooter className="justify-end"><Button onClick={() => edit('new')}><Plus />新建 Bot</Button></DialogFooter>
      </>}
    </DialogContent>
  </Dialog>
}

function BotEditor({ client, data, bot, saving, setSaving, cancel, changed }: BoardProps & {
  bot?: Bot; saving: boolean; setSaving: (value: boolean) => void; cancel: () => void; changed: () => void
}) {
  const known = useProjects(client, data)
  const [projects, setProjects] = useState(bot?.projects ?? [])
  const [error, setError] = useState('')
  const available = [...new Set([...known, ...projects])]
  function add(input: HTMLInputElement) {
    const path = input.value.trim()
    if (!BoardCardInputSchema.shape.repo_path.safeParse(path).success) {
      setError('请输入项目的绝对路径')
      input.focus()
      return
    }
    if (!projects.includes(path)) setProjects([...projects, path])
    input.value = ''
    setError('')
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const path = String(fields.get('cwd')).trim()
    const input: BotInput = {
      name: String(fields.get('name')).trim(),
      role_id: String(fields.get('role_id') ?? ''),
      projects: path && !projects.includes(path) ? [...projects, path] : projects,
      instructions: String(fields.get('instructions')).trim(),
      enabled: fields.has('enabled'),
      auto_review: fields.has('auto_review'),
    }
    if (!input.name || !input.role_id) return setError('请填写 Bot 名称并选择角色')
    if (!BotInputSchema.shape.projects.safeParse(input.projects).success) return setError('请至少绑定一个项目，使用绝对路径')
    setSaving(true)
    setError('')
    try {
      if (bot) await client.request<Bot>('/api/bots/' + encodeURIComponent(bot.id), { ...input, version: bot.version })
      else await client.request<Bot>('/api/bots', input)
      changed()
      cancel()
    } catch (cause) {
      if (bot && cause instanceof HttpError && cause.status === 409) {
        setError('此 Bot 已被更新。请返回列表，打开最新版本后重新编辑。')
        changed()
      } else setError(connectionError(cause, client))
    } finally { setSaving(false) }
  }
  return <form onSubmit={save}>
    <fieldset className="stack min-w-0" disabled={saving}>
      <div className="grid grid-cols-2 items-start gap-3">
        <label className="min-w-0">Bot 名称<Input autoFocus required name="name" defaultValue={bot?.name} placeholder="例如，前端开发" /></label>
        <label className="min-w-0">角色<select className={select} name="role_id" required defaultValue={bot?.role_id ?? ''}>
          <option value="">{data.roles.length ? '选择角色' : '暂无可用角色'}</option>
          {data.roles.map(role => <option key={role.id} value={role.id}>{role.name}</option>)}
        </select></label>
      </div>
      <fieldset className="min-w-0">
        <legend className="mb-1 font-medium">绑定项目 <small>已选 {projects.length}</small></legend>
        {available.length > 0 && <div className="mb-2 max-h-[142px] overflow-auto rounded-md border border-input p-1 lg:max-h-[154px]">
          {available.map(path => <label key={path} className="row min-h-9 cursor-pointer rounded px-2 hover:bg-muted max-lg:min-h-11">
            <input type="checkbox" className={check} checked={projects.includes(path)} onChange={event =>
              setProjects(event.target.checked ? [...projects, path] : projects.filter(item => item !== path))} />
            <span className="min-w-0 break-all font-normal">{path}</span>
          </label>)}
        </div>}
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1" onKeyDown={event => {
            if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !event.nativeEvent.isComposing) {
              event.preventDefault()
              add(event.target)
            }
          }}>
            <ProjectDirectory client={client} placeholder="输入项目的绝对路径" />
          </div>
          <Button variant="outline" onClick={event => add(event.currentTarget.form!.elements.namedItem('cwd') as HTMLInputElement)}>添加</Button>
        </div>
      </fieldset>
      <label>工作指令<Textarea rows={3} name="instructions" defaultValue={bot?.instructions} placeholder="可选，说明工作范围、约束或验收要求" /></label>
      <div className="flex flex-wrap gap-x-6 border-t border-border pt-2">
        <label className="row min-h-10 cursor-pointer"><input type="checkbox" className={check} name="enabled" defaultChecked={bot?.enabled ?? true} />启用 Bot</label>
        <label className="row min-h-10 cursor-pointer"><input type="checkbox" className={check} name="auto_review" defaultChecked={bot?.auto_review ?? false} />完成后自动送主 Agent 审核</label>
      </div>
      {!data.review_available && <small>主 Agent 暂不可用，可在看板中手动审核。</small>}
      <Alert>{error}</Alert>
      <DialogFooter className="justify-end">
        <Button variant="ghost" onClick={cancel}>返回列表</Button>
        <Button type="submit" disabled={saving || !data.roles.length}>{saving ? '保存中…' : bot ? '保存修改' : '创建 Bot'}</Button>
      </DialogFooter>
    </fieldset>
  </form>
}

export function NewCard({ client, data, project, created }: BoardProps & {
  project: string; created: (card: BoardCard) => void
}) {
  const [open, setOpen] = useState(false)
  const [saving, setSaving] = useState(false)
  return <Dialog open={open} onOpenChange={value => { if (!saving) setOpen(value) }}>
    <DialogTrigger asChild><Button><Plus />新建卡片</Button></DialogTrigger>
    <DialogContent className={dialog}>
      <DialogTitle>新建卡片</DialogTitle>
      <CardEditor client={client} data={data} project={project} saving={saving} setSaving={setSaving}
        created={card => { setOpen(false); created(card) }} cancel={() => setOpen(false)} />
    </DialogContent>
  </Dialog>
}

function CardEditor({ client, data, project, saving, setSaving, created, cancel }: BoardProps & {
  project: string; saving: boolean; setSaving: (value: boolean) => void; created: (card: BoardCard) => void; cancel: () => void
}) {
  const list = useId()
  const projects = useProjects(client, data)
  const [path, setPath] = useState(project)
  const [todo, setTodo] = useState(false)
  const [error, setError] = useState('')
  const bots = data.bots.filter(bot => bot.enabled && bot.projects.includes(path))
  useEffect(() => {
    // ProjectDirectory fills the native input without firing a change event.
    if (isSshWorkspace() || client.base.href !== location.origin + '/') return
    const desktop = (window as Window & { chrome?: { webview?: EventTarget } }).chrome?.webview
    if (!desktop) return
    function picked(event: Event) {
      if ('data' in event && typeof event.data === 'string') setPath(event.data.trim())
    }
    desktop.addEventListener('message', picked)
    return () => desktop.removeEventListener('message', picked)
  }, [client])
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const input: BoardCardInput = {
      title: String(fields.get('title')).trim(), goal_md: String(fields.get('goal_md')).trim(),
      repo_path: String(fields.get('cwd')).trim(), bot_id: String(fields.get('bot_id') ?? '') || null,
      status: todo ? 'todo' : 'backlog',
    }
    if (!input.title || !input.goal_md) return setError('请填写标题和说明')
    if (!BoardCardInputSchema.shape.repo_path.safeParse(input.repo_path).success) return setError('请输入项目的绝对路径')
    if (input.bot_id && !data.bots.some(bot => bot.id === input.bot_id && bot.enabled && bot.projects.includes(input.repo_path))) {
      setPath(input.repo_path)
      return setError('项目已变更，请重新选择 Bot')
    }
    setError('')
    setSaving(true)
    try {
      created(await client.request<BoardCard>('/api/board/cards', input))
    } catch (cause) { setError(connectionError(cause, client)) }
    finally { setSaving(false) }
  }
  return <form onSubmit={submit}>
    <fieldset className="stack min-w-0" disabled={saving}>
      <label>标题<Input required name="title" placeholder="要完成什么？" /></label>
      <label>说明<Textarea required rows={4} name="goal_md" placeholder="说明目标、背景和验收要求" /></label>
      <div onChange={event => {
        if (event.target instanceof HTMLInputElement) setPath(event.target.value.trim())
      }}>
        <ProjectDirectory client={client} list={list} directory={project} placeholder="选择项目或输入绝对路径" />
        <datalist id={list}>{projects.map(item => <option key={item} value={item} />)}</datalist>
      </div>
      <label>执行 Bot
        <select className={select} name="bot_id" defaultValue="">
          <option value="">自动匹配</option>
          {bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
        </select>
      </label>
      <fieldset className="flex items-center gap-5">
        <label className="row min-h-10 cursor-pointer"><input type="radio" name="status" className={check} checked={!todo} onChange={() => setTodo(false)} />待排期</label>
        <label className="row min-h-10 cursor-pointer"><input type="radio" name="status" className={check} checked={todo} onChange={() => setTodo(true)} />待办</label>
      </fieldset>
      {todo && <p role="status" className="text-[13px] text-muted-foreground">
        {path && !bots.length && '当前项目暂无可用 Bot。'}进入待办后，匹配的 Bot 将自动领取并启动施工。
      </p>}
      <Alert>{error}</Alert>
      <DialogFooter className="justify-end">
        <Button variant="ghost" onClick={cancel}>取消</Button>
        <Button type="submit" disabled={saving}>{saving ? '创建中…' : '创建卡片'}</Button>
      </DialogFooter>
    </fieldset>
  </form>
}

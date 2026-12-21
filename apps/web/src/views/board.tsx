import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { BoardCard, BoardData, BoardStatus, Bot, Task } from '@hitch/shared'
import { Archive, Activity, Bot as BotIcon, CheckCircle2, ExternalLink, Folder, RotateCcw, ShieldCheck } from 'lucide-react'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Textarea } from '../components/ui/textarea'
import { folder, label } from '../lib/format'
import './board.css'

export const boardLabels: Record<BoardStatus, string> = {
  backlog: '待排期', todo: '待办', in_progress: '施工中', in_review: '待审核',
  reviewing: '主 Agent 审核中', changes_requested: '已退回', blocked: '已阻塞', done: '已验收',
}
const lanes = [
  { id: 'backlog', name: '待排期', tone: 'text-subtle-foreground' },
  { id: 'todo', name: '待办', tone: 'text-muted-foreground' },
  { id: 'in_progress', name: '施工中', tone: 'text-running' },
  { id: 'in_review', name: '待审核', tone: 'text-review' },
  { id: 'blocked', name: '需处理', tone: 'text-warning' },
  { id: 'done', name: '已完成', tone: 'text-done' },
] as const
type Lane = typeof lanes[number]['id']
const taskLanes: Record<Task['status'], Lane> = {
  queued: 'todo', running: 'in_progress', awaiting_approval: 'blocked', completed: 'done',
  blocked: 'blocked', failed: 'blocked', cancelled: 'blocked',
}
export type Move = { action: 'backlog' | 'todo' | 'review' | 'approve' | 'reject'; bot_id?: string | null; note?: string }
type Row = {
  item: BoardCard | Task
  lane: Lane
  task?: Task
  bot?: Bot
  notice?: string
  reason?: string
}
function candidates(bots: Bot[], project: string) {
  return bots.filter(bot => bot.enabled && bot.projects.includes(project))
}

export function boardRows(tasks: Task[], data?: BoardData): Row[] {
  const remaining = new Map(tasks.map(task => [task.id, task]))
  const bots = data?.bots ?? []
  const rows: Row[] = []
  for (const card of data?.cards ?? []) {
    const task = card.task_id ? remaining.get(card.task_id) : undefined
    if (card.task_id) remaining.delete(card.task_id)
    const bot = bots.find(bot => bot.id === card.bot_id)
    const status = card.status
    let lane: Lane = status === 'reviewing' ? 'in_review' : status === 'changes_requested' ? 'blocked' : status
    let notice
    let reason = status === 'blocked' || status === 'changes_requested' ? card.note : undefined
    if (status === 'todo' || status === 'backlog') {
      const available = candidates(bots, card.repo_path)
      if (card.bot_id && !available.some(candidate => candidate.id === card.bot_id)) reason = '指定 Bot 已停用或解绑'
      else if (!available.length) reason = '等待绑定可用 Bot'
    } else if (status === 'in_progress' && task?.status === 'awaiting_approval') {
      lane = 'blocked'
      notice = '待审批'
    } else if (status === 'blocked' && task?.status === 'failed') notice = '施工失败'
    rows.push({ item: card, lane, task, bot, notice, reason })
  }
  for (const task of remaining.values()) rows.push({ item: task, lane: taskLanes[task.status], task })
  return data ? rows.sort((a, b) => b.item.updated_at - a.item.updated_at) : rows
}

function canSchedule(status: BoardStatus, lane: Lane) {
  if (lane !== 'backlog' && lane !== 'todo') return false
  return status === 'blocked' || status === 'changes_requested' ||
    (status === 'backlog' && lane === 'todo') || (status === 'todo' && lane === 'backlog')
}

type RowProps = {
  selected?: BoardCard | Task
  choose: (item: BoardCard | Task) => void
  busy: boolean
  canReview: boolean
  move: (card: BoardCard, change: Move) => void
  logs: (id: string) => void
  openApprovals?: (id: string) => void
}

export type ContextAction = {
  label: string
  onSelect: () => void
  icon?: ReactNode
  disabled?: boolean
}

export function ContextMenu({ children, actions }: { children: ReactNode; actions: ContextAction[] }) {
  const [point, setPoint] = useState<{ x: number; y: number }>()
  useEffect(() => {
    if (!point) return
    function close(event: MouseEvent) {
      if (!(event.target as HTMLElement).closest('[data-context-menu]')) setPoint(undefined)
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape') setPoint(undefined)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', escape)
    }
  }, [point])
  return <>
    <div style={{ display: 'contents' }} onContextMenu={event => {
      event.preventDefault()
      event.stopPropagation()
      setPoint({
        x: Math.max(8, Math.min(event.clientX, window.innerWidth - 226)),
        y: Math.max(8, Math.min(event.clientY, window.innerHeight - actions.length * 42 - 16)),
      })
    }}>{children}</div>
    {point && createPortal(
      <div className="context-menu" data-context-menu role="menu" style={{ left: point.x, top: point.y }}
        onContextMenu={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}>
        {actions.map(action => <button key={action.label} role="menuitem" disabled={action.disabled}
          onClick={() => { setPoint(undefined); if (!action.disabled) action.onSelect() }}>
          {action.icon}{action.label}
        </button>)}
      </div>, document.body,
    )}
  </>
}

export function BoardEntry({ row, choose, selected, drag, logs, openApprovals, move, busy, canReview }: RowProps & {
  row: Row
  drag?: (card?: BoardCard) => void
}) {
  const { item, bot, notice, reason, task } = row
  const card = 'task_id' in item ? item : undefined
  const draggable = !!(!busy && drag && card && (canSchedule(card.status, 'todo') || canSchedule(card.status, 'backlog')))
  const owner = card ? bot?.name ?? (card.bot_id ? 'Bot 不可用' : '自动匹配') : task?.assigned_role_id
  const project = item.repo_path
  const actions: ContextAction[] = [
    { label: '打开详情', icon: <ExternalLink />, onSelect: () => choose(item) },
  ]
  if (task) actions.push({ label: '查看日志', icon: <Activity />, onSelect: () => logs(task.id) })
  if (task?.status === 'awaiting_approval' && openApprovals)
    actions.push({ label: '打开审批', icon: <ShieldCheck />, onSelect: () => openApprovals(task.id) })
  if (card) {
    if (canSchedule(card.status, 'todo')) actions.push({
      label: card.status === 'blocked' ? '重试' : card.status === 'changes_requested' ? '重新排期' : '开始施工',
      icon: <RotateCcw />, disabled: busy, onSelect: () => move(card, { action: 'todo', bot_id: card.bot_id }),
    })
    if (canSchedule(card.status, 'backlog')) actions.push({
      label: '移回待排期', icon: <Archive />, disabled: busy, onSelect: () => move(card, { action: 'backlog' }),
    })
    if (card.status === 'in_review') {
      actions.push({ label: '主 Agent 审核', icon: <Activity />, disabled: !canReview, onSelect: () => move(card, { action: 'review' }) })
      actions.push({ label: '人工通过', icon: <CheckCircle2 />, disabled: busy, onSelect: () => move(card, { action: 'approve' }) })
    }
  }
  return <ContextMenu actions={actions}><button type="button" id={'board-item-' + item.id}
    className={drag ? 'board-entry' : 'board-entry wb-list-row'}
    aria-pressed={selected === item} onClick={() => choose(item)}
    draggable={draggable} onDragStart={event => {
      if (!draggable || !card) return
      event.dataTransfer.setData('text/plain', card.id)
      event.dataTransfer.effectAllowed = 'move'
      drag?.(card)
    }} onDragEnd={() => drag?.()}>
    <span className="board-meta board-path" title={project ?? undefined}>
      {project && <><Folder /><span className="truncate">{folder(project)}</span></>}
      {!card && <span className="shrink-0">普通任务</span>}
    </span>
    <span className="board-summary">
      <b>{item.title}</b>
      {reason && <small title={reason}>{reason}</small>}
      {!card && task?.current_stage !== item.status && <code>{task?.current_stage}</code>}
    </span>
    <Badge tone={notice ? 'blocked' : item.status}>
      {notice ?? (card ? boardLabels[card.status] : label(item.status))}
    </Badge>
    {owner && <span className="board-meta board-owner" title={owner}><BotIcon /><span className="truncate">{owner}</span></span>}
  </button></ContextMenu>
}

export function BoardColumns({ rows, move, busy, ...props }: RowProps & { rows: Row[] }) {
  const [dragged, drag] = useState<BoardCard>()
  return <div className="board-columns">
    {lanes.map(({ id, name, tone }) => {
      const items = rows.filter(row => row.lane === id)
      const allowed = !busy && dragged && canSchedule(dragged.status, id)
      return <section key={id} className="board-lane" aria-label={name} data-lane={id} data-drop={!!allowed}
        onDragOver={event => {
          if (!allowed) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'move'
        }}
        onDrop={event => {
          event.preventDefault()
          if (allowed && dragged && (id === 'backlog' || id === 'todo')) move(dragged, { action: id })
          drag(undefined)
        }}>
        <h2><span className={'size-2 rounded-full bg-current ' + tone} />{name}<small>{items.length}</small></h2>
        {allowed && <small className="board-empty">松开以移入</small>}
        {items.map(row => <BoardEntry {...props} key={row.item.id} row={row} drag={drag} move={move} busy={busy} />)}
      </section>
    })}
  </div>
}

export function CardDetail({ card, data, busy, canReview, move, assigned, assign, note, edit }: {
  card: BoardCard
  data: BoardData
  busy: boolean
  canReview: boolean
  move: (change: Move) => void
  assigned?: string
  assign: (id: string) => void
  note?: string
  edit: (note?: string) => void
}) {
  const rejecting = note !== undefined
  const bots = candidates(data.bots, card.repo_path)
  const bot = data.bots.find(bot => bot.id === card.bot_id)
  const selection = assigned ?? card.bot_id ?? ''
  const unavailable = !!selection && !bots.some(bot => bot.id === selection)
  const schedule = canSchedule(card.status, 'todo')
  return <div className="stack board-card-detail">
    <Badge tone={card.status === 'done' ? 'completed' : card.status}>{boardLabels[card.status]}</Badge>
    <h2>{card.title}</h2>
    <div className="row text-xs text-muted-foreground"><Folder /><span>{card.repo_path}</span></div>
    <p className="whitespace-pre-wrap">{card.goal_md}</p>
    {card.note && <p className="whitespace-pre-wrap rounded-md bg-muted p-3 text-[13px]">{card.note}</p>}
    {schedule ? <label>分配 Bot
      <select value={selection} disabled={busy} onChange={event => assign(event.target.value)}>
        {unavailable && <option disabled value={selection}>原 Bot 已停用或解绑，请重新选择</option>}
        <option value="">自动匹配</option>
        {bots.map(candidate => <option key={candidate.id} value={candidate.id}>{candidate.name}</option>)}
      </select>
    </label> : <div className="row"><BotIcon />{bot?.name ?? (card.bot_id ? 'Bot 不可用' : '自动匹配')}</div>}
    {(schedule || card.status === 'todo') && !bots.length && <small>排期后等待绑定并启用项目 Bot。</small>}
    {(schedule || card.status === 'todo' || (card.status === 'in_review' && !rejecting)) && <div className="row wrap">
      {schedule && <Button disabled={busy || unavailable} onClick={() => move({ action: 'todo', bot_id: selection || null })}>
        {card.status === 'blocked' && <RotateCcw />}
        {card.status === 'blocked' ? '重试' : card.status === 'changes_requested' ? '重新排期' : '开始施工'}
      </Button>}
      {canSchedule(card.status, 'backlog') &&
        <Button variant="outline" disabled={busy} onClick={() => move({ action: 'backlog' })}>移回待排期</Button>}
      {card.status === 'in_review' && !rejecting && <>
        <Button disabled={!canReview} onClick={() => move({ action: 'review' })}>主 Agent 审核</Button>
        <Button variant="outline" disabled={busy} onClick={() => move({ action: 'approve' })}>人工通过</Button>
        <Button variant="outline" disabled={busy} onClick={() => edit('')}>退回修改</Button>
        {!data.review_available && <small>主 Agent 暂不可用，可人工验收或退回。</small>}
      </>}
    </div>}
    {card.status === 'in_review' && rejecting && <>
      <label>退回原因<Textarea autoFocus value={note} onChange={event => edit(event.target.value)} /></label>
      <div className="row">
        <Button variant="destructive" disabled={busy || !note.trim()} onClick={() => move({ action: 'reject', note: note.trim() })}>确认退回</Button>
        <Button variant="outline" disabled={busy} onClick={() => edit()}>取消</Button>
      </div>
    </>}
  </div>
}

import { useState } from 'react'
import type { BoardCard, BoardData, BoardStatus, Bot, Task } from '@hitch/shared'
import { Archive, Bot as BotIcon, CheckCircle2, Circle, CircleAlert, CircleDashed, CircleDot, Folder, RotateCcw } from 'lucide-react'
import { Badge } from '../components/ui/badge'
import { Button } from '../components/ui/button'
import { Textarea } from '../components/ui/textarea'
import { label } from '../lib/format'
import './board.css'

export const boardLabels: Record<BoardStatus, string> = {
  backlog: '待排期', todo: '待办', in_progress: '施工中', in_review: '待审核',
  reviewing: '主 Agent 审核中', changes_requested: '已退回', blocked: '已阻塞', done: '已验收',
}
const lanes = [
  { id: 'backlog', name: '待排期', icon: Archive },
  { id: 'todo', name: '待办', icon: Circle },
  { id: 'in_progress', name: '施工中', icon: CircleDot },
  { id: 'in_review', name: '待审核', icon: CircleDashed },
  { id: 'blocked', name: '需处理', icon: CircleAlert },
  { id: 'done', name: '已完成', icon: CheckCircle2 },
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
    if (status === 'todo' || status === 'backlog') {
      const available = candidates(bots, card.repo_path)
      if (card.bot_id && !available.some(candidate => candidate.id === card.bot_id)) notice = '指定 Bot 已停用或解绑'
      else if (!available.length) notice = '等待绑定可用 Bot'
    } else if (status === 'in_progress' && task?.status === 'awaiting_approval') {
      lane = 'blocked'
      notice = '待审批'
    } else if (status === 'blocked' && task?.status === 'failed') notice = '施工失败'
    rows.push({ item: card, lane, task, bot, notice })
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
}
export function BoardEntry({ row, choose, selected, drag }: RowProps & {
  row: Row
  drag?: (card?: BoardCard) => void
}) {
  const { item, bot, notice } = row
  const card = 'task_id' in item ? item : undefined
  const draggable = !!(drag && card && (canSchedule(card.status, 'todo') || canSchedule(card.status, 'backlog')))
  const owner = card ? bot?.name ?? (card.bot_id ? 'Bot 不可用' : '自动匹配') : row.task?.assigned_role_id
  const project = item.repo_path
  const showStatus = !drag || !card || card.status !== row.lane || row.lane === 'blocked' || row.lane === 'done'
  const tone = row.lane === 'done' ? 'completed' : row.lane
  return <button type="button" id={'board-item-' + item.id} className="board-entry"
    aria-pressed={selected === item} onClick={() => choose(item)}
    draggable={draggable} onDragStart={event => {
      if (!draggable || !card) return
      event.dataTransfer.setData('text/plain', card.id)
      event.dataTransfer.effectAllowed = 'move'
      drag?.(card)
    }} onDragEnd={() => drag?.()}>
    <span className="board-meta">
      {project && <span title={project}><Folder />{project.split(/[/\\]/).filter(Boolean).at(-1) || project}</span>}
      {!card && <span>普通任务</span>}
    </span>
    <b>{item.title}</b>
    {(item.status === 'blocked' || item.status === 'changes_requested') && card?.note && <small>{card.note}</small>}
    <span className="board-meta">
      {owner && <span title={owner}><BotIcon />{owner}</span>}
      {notice && <Badge tone="blocked">{notice}</Badge>}
      {showStatus && (!notice || !drag) && <Badge tone={card ? tone : item.status}>
        {card ? boardLabels[card.status] : label(item.status)}
      </Badge>}
      {!card && row.task?.current_stage !== item.status && <code>{row.task?.current_stage}</code>}
    </span>
  </button>
}

export function BoardColumns({ rows, move, busy, ...props }: RowProps & {
  rows: Row[]
  busy: boolean
  move: (card: BoardCard, change: Move) => void
}) {
  const [dragged, drag] = useState<BoardCard>()
  return <div className="board-columns">
    {lanes.map(({ id, name, icon: Icon }) => {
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
        <h2><Icon />{name}<small>{items.length}</small></h2>
        {items.map(row => <BoardEntry {...props} key={row.item.id} row={row} drag={drag} />)}
        {!items.length && <small className="board-empty">{allowed ? '松开以移入' : '暂无任务'}</small>}
      </section>
    })}
  </div>
}

export function CardDetail({ card, data, busy, move }: {
  card: BoardCard
  data: BoardData
  busy: boolean
  move: (change: Move) => void
}) {
  const [assigned, assign] = useState<string>()
  const [rejecting, reject] = useState(false)
  const [note, edit] = useState('')
  const bots = candidates(data.bots, card.repo_path)
  const bot = data.bots.find(bot => bot.id === card.bot_id)
  const selection = assigned ?? card.bot_id ?? ''
  const unavailable = !!selection && !bots.some(bot => bot.id === selection)
  const schedule = canSchedule(card.status, 'todo')
  return <div className="stack board-card-detail">
    <Badge tone={card.status === 'done' ? 'completed' : card.status}>{boardLabels[card.status]}</Badge>
    <h2>{card.title}</h2>
    <div className="row wrap"><Folder />{card.repo_path}</div>
    <p className="whitespace-pre-wrap">{card.goal_md}</p>
    {card.note && <p className="whitespace-pre-wrap rounded-md bg-muted p-3">{card.note}</p>}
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
        <Button disabled={busy || !data.review_available} onClick={() => move({ action: 'review' })}>主 Agent 审核</Button>
        <Button variant="outline" disabled={busy} onClick={() => move({ action: 'approve' })}>人工通过</Button>
        <Button variant="outline" disabled={busy} onClick={() => reject(true)}>退回修改</Button>
        {!data.review_available && <small>主 Agent 暂不可用，可人工验收或退回。</small>}
      </>}
    </div>}
    {card.status === 'in_review' && rejecting && <>
      <label>退回原因<Textarea autoFocus value={note} onChange={event => edit(event.target.value)} /></label>
      <div className="row">
        <Button variant="destructive" disabled={busy || !note.trim()} onClick={() => move({ action: 'reject', note: note.trim() })}>确认退回</Button>
        <Button variant="outline" disabled={busy} onClick={() => reject(false)}>取消</Button>
      </div>
    </>}
  </div>
}

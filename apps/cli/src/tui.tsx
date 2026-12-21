import { useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react'
import { Box, Text, render, useApp, useInput, useStdout, type Key } from 'ink'
import type { Approval, BoardCard, BoardData, BoardStatus, ChatMessage, ChatSession, QueuedPrompt, Task, MainAgentRuntimeResponse, MainAgentRuntime } from '@hitch/shared'
import { promptText, type Client, type PromptReply } from './client.js'
import { TaskPane, type Detail } from './task-pane.js'
import { message, useEvents, useReply, useResource } from './tui-data.js'
import { masked, useComposer } from './composer.js'
import { messageRows, wrap, type ChatLine, type Span } from './markdown.js'

import { parseArgs, stripVTControlCharacters } from 'node:util'
import { Writable } from 'node:stream'
import { chatCommand } from './chat-command.js'
import { agentFlags, agentTarget, engineLabel, engineSummary } from './agent.js'

type Focus = 'agent_picker' | 'chat_input' | 'reject_input' | 'board_reject_input' | 'help_overlay' | 'nav'
type Pending = Omit<Approval, 'task_id'> & { task_id: string | null }
type SessionDetail = { session: ChatSession; messages: ChatMessage[]; queuedPrompts: QueuedPrompt[] }
type SessionRow = Pick<ChatSession, 'id' | 'title' | 'cwd' | 'attention_state' | 'updated_at' | 'unread_count' | 'role_id'>
type SidebarEntry = { kind: 'project'; cwd: string } | ({ kind: 'session' } & SessionRow)
const historyLimit = 50
function sessionLines({ messages, queuedPrompts }: SessionDetail): ChatLine[] {
  return [
    // Older daemons ignore the limit query and send the full transcript.
    ...messages.slice(-historyLimit).map<ChatLine>(item => item.role === 'user'
      ? { who: '你', text: masked(item.content_md) } : { who: 'Hitch', text: item.content_md }),
    ...queuedPrompts.map<ChatLine>(item => ({ who: '你', text: '已排队 · ' + masked(item.text) })),
  ]
}
function busy({ session, queuedPrompts }: SessionDetail) {
  return session.attention_state === 'working' || session.attention_state === 'blocked' || queuedPrompts.length > 0
}
type Worker = { id: string; status: string; tags: string[]; lastHeartbeat: number; activeRuns: number; maxConcurrency: number }
type Health = { mode?: string; pid: number; uptimeMs: number; scheduler: { active: number; queued: number; maxConcurrent: number } }
function spans(row: Span[]) {
  return row.map(({ text, ...style }, i) => <Text key={i} {...style}>{text}</Text>)
}

function projectName(path: string) {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
}

function mouseClick(input: string) {
  const match = /^\x1b?\[<(\d+);(\d+);(\d+)([mM])$/.exec(input)
  if (!match || match[4] !== 'M' || (Number(match[1]) & 3) !== 0) return
  return { x: Number(match[2]), y: Number(match[3]) }
}
function terminalWidth(text: string) {
  return [...text].reduce((width, char) => width + (char.codePointAt(0)! > 0xff ? 2 : 1), 0)
}
function tabAt(x: number) {
  let start = 1
  for (let i = 0; i < tabs.length; i++) {
    const end = start + terminalWidth(` [${i + 1}] ${tabs[i]} `) - 1
    if (x >= start && x <= end) return i
    start = end + 1
  }
}
function formatMessage(line: ChatLine, columns: number, streaming = false) {
  const marker = line.who === '你' ? '› ' : line.who === '错误' ? '! ' : '• '
  const color = line.who === '你' ? 'cyan' : line.who === '错误' ? 'red' : 'green'
  return messageRows(line, columns, streaming).map((row, i) => ({ row, prefix: i ? '  ' : marker, color, user: line.who === '你' }))
}

function Working({ activity, writing }: { activity: string; writing: boolean }) {
  const [started] = useState(Date.now)
  const [tick, advance] = useReducer(n => n + 1, 0)
  useEffect(() => {
    const timer = setInterval(advance, writing ? 1000 : 160)
    return () => clearInterval(timer)
  }, [writing])
  const seconds = Math.floor((Date.now() - started) / 1000)
  const icon = writing ? '✦' : '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[tick % 10]
  return <Text wrap="truncate-end"><Text color={writing ? 'cyan' : 'yellow'}>{icon} {activity || (writing ? '正在输出' : '思考中')}</Text><Text dimColor> · {seconds}s · Esc 中断</Text></Text>
}

const tabs = ['对话', '任务', '审批', '事件', '节点', '看板']
const boardLanes: { status: BoardStatus; label: string }[] = [
  { status: 'backlog', label: '待排期' },
  { status: 'todo', label: '待办' },
  { status: 'in_progress', label: '施工中' },
  { status: 'in_review', label: '待审核' },
  { status: 'blocked', label: '需处理' },
  { status: 'done', label: '已完成' },
]
const boardStatusLabel: Record<BoardStatus, string> = {
  backlog: '待排期', todo: '待办', in_progress: '施工中', in_review: '待审核',
  reviewing: '主 Agent 审核中', changes_requested: '已退回', blocked: '已阻塞', done: '已验收',
}
type BoardAction = 'backlog' | 'todo' | 'review' | 'approve' | 'reject'
type BoardViewRow = { kind: 'lane'; status: BoardStatus; label: string; count: number } | { kind: 'card'; card: BoardCard }
const boardLane = (status: BoardStatus): BoardStatus => status === 'reviewing' ? 'in_review' : status === 'changes_requested' ? 'blocked' : status
const boardActionLabel: Record<BoardAction, string> = {
  backlog: '移回待排期', todo: '开始施工', review: '主 Agent 审核', approve: '人工通过', reject: '退回修改',
}
function boardActions(card: BoardCard, data?: BoardData): BoardAction[] {
  if (card.status === 'backlog') return ['todo']
  if (card.status === 'todo' || card.status === 'blocked' || card.status === 'changes_requested') return ['todo', 'backlog']
  if (card.status === 'in_review') return [ ...(data?.review_available ? ['review' as const] : []), 'approve', 'reject' ]
  return []
}
const clock = (time: number) => new Date(time).toLocaleTimeString()
const clamp = (n: number, max: number) => Math.max(0, Math.min(n, max))
const color = (status: string) => ({
  failed: 'red', rejected: 'red', running: 'blue', starting: 'blue', queued: 'yellow',
  awaiting_approval: 'yellow', completed: 'green', succeeded: 'green',
})[status]

export function Tui({ client, mode }: { client: Client; mode: string }) {
  const { exit } = useApp()
  const { stdout } = useStdout()
  const [, resize] = useReducer(n => n + 1, 0)
  const [tab, setTab] = useState(0)
  const [focus, setFocus] = useState<Focus>('chat_input')
  const [sidebar, setSidebar] = useState(false)
  const [sidebarCursor, setSidebarCursor] = useState(0)
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [refresh, reload] = useReducer(n => n + 1, 0)
  const [retry, reconnect] = useReducer(n => n + 1, 0)
  // Reserve the terminal's last row and column to avoid automatic scrolling.
  const height = Math.max(1, (stdout.rows || 24) - 1), width = stdout.columns || 100
  const columns = Math.max(4, width - 4)
  const composer = useComposer(columns)
  const [chat, setChat] = useState<ChatLine[]>([])
  const live = useReply()
  const { activity, setActivity } = live
  const [pendingPrompts, setPending] = useState(0)
  const [following, setFollowing] = useState(false)
  const sending = pendingPrompts > 0 || following
  const [sessionId, setSessionId] = useState<string>()
  const [switchingSession, setSwitchingSession] = useState(false)
  const openingSession = useRef(false)
  const sessions = '/api/main-agent/sessions'
  const sessionPath = sessions + '/' + encodeURIComponent(sessionId ?? 'default')
  const stream = useEvents(client, retry, tab === 3, event => {
    if (!sending) return
    const data = JSON.parse(event.payload_json)
    if (data?.sessionId !== (sessionId ?? 'default')) return
    if (event.event_type === 'chat_session_message_chunk' && typeof data.text === 'string') {
      live.append(data.text)
    } else if (event.event_type === 'chat_session_thought_chunk' && typeof data.update?.content?.text === 'string') {
      live.append(data.update.content.text, true)
    } else if (event.event_type === 'chat_session_tool_call' && typeof data.update?.title === 'string') {
      setActivity(stripVTControlCharacters(data.update.title).replace(/[\x00-\x1f\x7f-\x9f]/g, ' '))
    } else if (event.event_type === 'chat_session_attention_changed') {
      if (following && (data.attention_state === 'done' || data.attention_state === 'idle')) live.clear()
      setActivity(data.attention_state === 'blocked' ? '等待审批 · Tab 切换到审批页' : '')
    } else if (event.event_type === 'chat_session_error') {
      setEngineError(data.message)
    }
  })
  const revision = refresh + stream.revision
  // A queued prompt has no second HTTP response. Follow the session until its last turn settles.
  const followed = useResource<SessionDetail>(client, following && !pendingPrompts ? sessionPath + '?limit=' + historyLimit : undefined, revision)
  useEffect(() => {
    if (!followed?.data) return
    setChat(sessionLines(followed.data))
    setFollowing(busy(followed.data))
  }, [followed])
  const health = useResource<Health>(client, '/health', refresh)
  const sessionRows = useResource<SessionRow[]>(client, sidebar ? sessions : undefined, revision)
  const approvals = useResource<Pending[]>(client, '/api/approvals', revision)
  const tasks = useResource<Task[]>(client, tab === 1 ? '/api/tasks' : undefined, revision)
  const nodes = useResource<Worker[]>(client, tab === 4 ? '/api/nodes' : undefined, refresh)
  const board = useResource<BoardData>(client, tab === 5 ? '/api/board' : undefined, revision)
  const [taskId, selectTask] = useState('')
  const [approvalId, selectApproval] = useState('')
  const [boardCardId, selectBoardCard] = useState('')
  const [boardExpanded, setBoardExpanded] = useState(false)
  const [collapsedBoardLanes, setCollapsedBoardLanes] = useState<Record<string, boolean>>({})
  const [boardBusy, setBoardBusy] = useState(false)
  const [boardError, setBoardError] = useState('')
  const taskRows = tasks?.data ?? [], pending = approvals?.data ?? []
  const ti = Math.max(0, taskRows.findIndex(t => t.id === taskId))
  const ai = Math.max(0, pending.findIndex(a => a.id === approvalId))
  const task = taskRows[ti], approval = pending[ai]
  const boardCards = board?.data?.cards ?? []
  const boardCard = boardCards.find(card => card.id === boardCardId)
  const boardRows = useMemo<BoardViewRow[]>(() => boardLanes.flatMap(lane => [
    { kind: 'lane' as const, status: lane.status, label: lane.label,
      count: boardCards.filter(card => boardLane(card.status) === lane.status).length },
    ...(collapsedBoardLanes[lane.status] ? [] : boardCards.filter(card => boardLane(card.status) === lane.status)
      .map(card => ({ kind: 'card' as const, card }))),
  ]), [boardCards, collapsedBoardLanes])
  const detail = useResource<Detail>(client, task && '/api/tasks/' + encodeURIComponent(task.id), revision)
  useEffect(() => {
    if (!boardCards.length) return
    if (!boardCardId || !boardCards.some(card => card.id === boardCardId)) {
      selectBoardCard(boardCards[0]!.id)
      setBoardExpanded(false)
    }
  }, [boardCardId, boardCards])
  const sidebarEntries = useMemo<SidebarEntry[]>(() => {
    const grouped = new Map<string, SessionRow[]>()
    for (const row of sessionRows?.data ?? []) {
      const group = grouped.get(row.cwd) ?? []
      group.push(row)
      grouped.set(row.cwd, group)
    }
    return [...grouped].flatMap(([cwd, rows]) => [
      { kind: 'project' as const, cwd },
      ...(collapsedProjects[cwd] ? [] : rows.map(row => ({ kind: 'session' as const, ...row }))),
    ])
  }, [collapsedProjects, sessionRows?.data])
  const [reason, setReason] = useState('')
  const [rejectId, setRejectId] = useState('')
  const [decisionError, setDecisionError] = useState('')
  const [deciding, setDeciding] = useState(false)
  const prompt = useRef(new AbortController())
  const decision = useRef<AbortController | null>(null)
  const [scroll, setScroll] = useState<number | null>(null)
  useEffect(() => {
    stdout.on('resize', resize)
    const timer = setInterval(reload, 10000)
    return () => {
      stdout.off('resize', resize)
      clearInterval(timer)
      prompt.current?.abort()
      decision.current?.abort()
    }
  }, [stdout])

  const runtime = useResource<MainAgentRuntimeResponse>(client, '/api/main-agent/runtime', revision)
  const [cursor, setCursor] = useState(0)
  const [switching, setSwitching] = useState(false)
  const [engineError, setEngineError] = useState('')
  const presets = runtime?.data?.presets ?? []
  async function switchEngine(target: MainAgentRuntime) {
    if (switching) return
    setSwitching(true)
    setEngineError('')
    try {
      const next = await client.setMainAgentRuntime(target)
      setChat(lines => [...lines, { who: 'Hitch', text: '已切换 ' + engineLabel(next) }])
      setFocus(current => current === 'agent_picker' ? 'nav' : current)
      reload()
    } catch (error) {
      const detail = message(error)
      const reason = detail.replace(/^HTTP 400\s*/, '').replace(/^Error:\s*/, '').trim()
      setEngineError(detail.startsWith('HTTP 409') ? '主 Agent 正在运行或存在待审批操作，请等待结束后重试' :
        detail.startsWith('HTTP 400') ? '参数非法：' + (reason || '请检查预设名、Base URL 或 API 类型') : detail)
    } finally { setSwitching(false) }
  }
  async function openSession(id: string) {
    if (openingSession.current || id === sessionId) {
      setSidebar(false)
      return
    }
    openingSession.current = true
    setSwitchingSession(true)
    try {
      const path = sessions + '/' + encodeURIComponent(id)
      const previous = await client.request<SessionDetail>(path + '?limit=' + historyLimit)
      await client.request(path + '/read', {})
      prompt.current.abort()
      prompt.current = new AbortController()
      setPending(0)
      live.clear()
      setSessionId(id)
      setFollowing(busy(previous))
      setChat(sessionLines(previous))
      setSidebar(false)
    } finally {
      openingSession.current = false
      setSwitchingSession(false)
    }
  }
  async function send() {
    const text = composer.text.trim()
    // Guard rapid Enter presses before render and keep the old session locked until the new frame commits.
    if (!text || openingSession.current || switchingSession) return
    composer.submit()
    setScroll(null)
    if (text === '/help') return setFocus('help_overlay')
    if (text === '/quit') return exit()
    if (text === '/clear') return setChat([])
    if (/^\/agent(?:\s|$)/.test(text)) {
      if (switching) return
      setEngineError('')
      setChat(lines => [...lines, { who: '你', text: masked(text) }])
      const [, driver, ...args] = text.split(/\s+/)
      try {
        if (!driver) {
          const state = await client.getMainAgentRuntime()
          setChat(lines => [...lines, { who: 'Hitch', text: engineSummary(state) + ' · ' + state.presets.join(', ') + ' · /agent acp <preset> | /agent pi --model ID --base-url URL' }])
        } else {
          let values: Partial<Record<keyof typeof agentFlags, string>>
          try { values = parseArgs({ args: driver === 'acp' ? ['--preset', ...args] : args, options: agentFlags }).values }
          catch { throw new Error('参数非法，请检查预设名、Base URL 或 API 类型') }
          await switchEngine(agentTarget({ ...values, driver })!)
        }
      } catch (error) { setEngineError(message(error)) }
      return
    }
    const stop = prompt.current
    setChat(lines => [...lines, { who: '你', text: masked(text) }])
    try {
      const command = chatCommand(text)
      if (command?.kind === 'list') {
        const rows = await client.request<{ attention_state: string; id: string; title: string }[]>(sessions)
        setChat(lines => [...lines, { who: 'Hitch', text: rows.map(row => `[${row.attention_state.toUpperCase()}] ${row.id} ${row.title}`).join('\n') || '暂无会话' }])
        return
      }
      if (command?.kind === 'use') {
        await openSession(command.id)
        return
      }
      if (command?.kind === 'new') {
        openingSession.current = true
        setSwitchingSession(true)
        try {
          const id = (await client.request<{ id: string }>(sessions, command.body)).id
          const path = sessions + '/' + encodeURIComponent(id)
          await client.request(path + '/read', {})
          if (stop.signal.aborted) return
          stop.abort()
          prompt.current = new AbortController()
          setPending(0)
          live.clear()
          setSessionId(id)
          setFollowing(false)
          setChat([])
        } finally {
          openingSession.current = false
          setSwitchingSession(false)
        }
        return
      }
      if (command?.kind === 'promote') {
        const task = await client.request<{ taskId: string }>(sessionPath + '/promote', { playbookId: command.playbookId })
        setChat(lines => [...lines, { who: 'Hitch', text: 'Task ' + task.taskId }])
        return
      }
      if (!sending) live.clear()
      setPending(count => count + 1)
      const reply = await client.request<PromptReply>('/api/main-agent/prompt',
        { sessionId, text: command?.text ?? text, deliveryMode: command?.kind }, stop.signal).finally(() => {
          if (!stop.signal.aborted) setPending(count => count - 1)
        })
      if (stop.signal.aborted) return
      const answer = promptText(reply)
      if ('position' in reply) {
        setFollowing(true)
        setActivity(answer)
        return
      }
      const line: ChatLine = { who: 'Hitch', text: answer }
      if (reply.interrupted || sending) live.clear()
      else live.finish(line)
      setChat(lines => [...lines, line])
    } catch (error) {
      if (!stop.signal.aborted) setChat(lines => [...lines, { who: '错误', text: message(error) }])
    }
  }
  async function decide(id: string, status: 'approved' | 'rejected') {
    if (decision.current) return
    const stop = new AbortController()
    decision.current = stop
    setDeciding(true)
    setDecisionError('')
    try {
      await client.request('/api/approvals/' + encodeURIComponent(id) + '/decide', {
        status, decided_via: 'cli', ...(status === 'rejected' && { decision_note: reason.trim() }),
      }, AbortSignal.any([stop.signal, AbortSignal.timeout(client.timeout)]))
    } catch (error) {
      if (stop.signal.aborted) return
      setDecisionError(message(error))
      if (!message(error).startsWith('HTTP 409')) return
    } finally { decision.current = null; setDeciding(false) }
    if (status === 'rejected') {
      setFocus(current => current === 'reject_input' ? 'nav' : current)
      setReason('')
    }
    reload()
  }
  async function moveBoard(card: BoardCard, action: BoardAction, note?: string) {
    if (boardBusy) return
    setBoardBusy(true)
    setBoardError('')
    try {
      const saved = await client.request<BoardCard>('/api/board/cards/' + encodeURIComponent(card.id), {
        version: card.version, action, ...(note && { note }),
      })
      selectBoardCard(saved.id)
      setBoardExpanded(true)
      reload()
    } catch (error) {
      setBoardError(message(error))
      reload()
    } finally { setBoardBusy(false) }
  }

  const wide = width >= 100
  const editing = focus === 'chat_input'
  const inputHeight = Math.min(composer.rows.length, Math.max(1, Math.min(5, Math.floor(height / 4))))
  const inputStart = clamp(composer.cursor - inputHeight + 1, composer.rows.length - inputHeight)
  const menuHeight = editing ? Math.min(composer.menu.length, Math.max(1, Math.min(5, height - 10))) : 0
  const menuStart = Math.max(0, composer.choice - menuHeight + 1)
  const errors = [engineError, boardError, followed?.error, runtime?.error, health?.error, approvals?.error, tasks?.error, detail?.error, nodes?.error, board?.error, stream.error].filter(Boolean)
  const thought = useMemo(() => {
    if (!sending || activity || !live.thought) return []
    const text = stripVTControlCharacters(live.thought).replace(/[\x00-\x1f\x7f-\x9f]+/g, ' ').trim()
    return wrap([{ text }], Math.max(2, columns - 2)).slice(-2)
  }, [sending, activity, live.thought, columns])
  const reserved = 6 + Number(!editing) + Number(errors.length > 0) + Number(sending) + inputHeight + menuHeight + thought.length
  const limit = Math.max(1, height - (tab === 0 ? reserved : 10))
  const typing = !!live.final && chat.at(-1) === live.final
  const history = useMemo(() => (typing ? chat.slice(0, -1) : chat).flatMap((line, index) => {
    const rows = formatMessage(line, columns)
    return index ? [null, ...rows] : rows
  }), [chat, columns, typing])
  const preview = useMemo(() => {
    if (!(sending || typing) || !live.text) return []
    const rows = formatMessage({ who: 'Hitch', text: live.text }, columns, true)
    if (!activity && !live.thought) rows.at(-1)?.row.push({ text: '▍', color: 'cyan' })
    return rows
  }, [sending, typing, live.text, activity, live.thought, columns])
  // Count separators in the scroll range, including the gap before the first token.
  const transcript = useMemo(() => {
    if (!history.length) return preview
    return sending || preview.length ? history.concat(null, preview) : history
  }, [history, preview, sending])
  const listLimit = wide ? limit : Math.min(6, Math.ceil(limit / 3))
  const listStart = Math.max(0, ti - listLimit + 1)
  const taskListStartY = 4 + Number(errors.length > 0)
  const approvalStart = Math.max(0, ai - limit + 1)
  const approvalRows = pending.slice(approvalStart, approvalStart + limit)
  const taskListWidth = wide ? Math.floor(width * 0.38) : width
  const detailHeight = Math.max(1, limit - listLimit)
  const boardDetailReserve = boardExpanded && boardCard ? 6 + Number(!!boardCard.note) + boardActions(boardCard, board?.data).length : 0
  const boardListLimit = Math.max(1, limit - boardDetailReserve)
  const total = tab === 0 ? transcript.length : tab === 3 ? stream.rows.length : tab === 5 ? boardRows.length : nodes?.data?.length ?? 0
  const start = clamp(scroll ?? (tab === 4 || tab === 5 ? 0 : total), total - (tab === 5 ? boardListLimit : limit))
  function page(next: number) {
    if (tab === 0 && next === -1) next = 4
    setTab((next + tabs.length) % tabs.length)
    setFocus('nav')
    setScroll(null)
    setSidebar(false)
  }
  function handleKey(input: string, key: Key) {
    const click = mouseClick(input)
    if (click) {
      if (!editing && focus === 'nav' && click.y === 2) {
        const next = tabAt(click.x)
        if (next !== undefined) {
          page(next)
          return
        }
      }
      if (sidebar && focus === 'nav' && tab === 0 && click.x <= sidebarWidth) {
        const index = click.y - 5
        const entry = sidebarEntries[index]
        if (entry) {
          setSidebarCursor(index)
          if (entry.kind === 'project') setCollapsedProjects(value => ({ ...value, [entry.cwd]: !value[entry.cwd] }))
          else void openSession(entry.id).catch(error => setEngineError(message(error)))
        }
      }
      if (focus === 'nav' && tab === 1 && click.x <= taskListWidth && click.y >= taskListStartY) {
        const task = taskRows[listStart + click.y - taskListStartY]
        if (task) {
          selectTask(task.id)
          setScroll(null)
          return
        }
      }
      if (focus === 'nav' && tab === 2 && click.y >= taskListStartY) {
        const approval = approvalRows[click.y - taskListStartY]
        if (approval) {
          selectApproval(approval.id)
          setScroll(null)
          return
        }
      }
      if (focus === 'nav' && tab === 5) {
        const rowIndex = click.y - boardStartY
        const row = boardRows[start + rowIndex]
        if (row?.kind === 'lane') {
          setCollapsedBoardLanes(value => ({ ...value, [row.status]: !value[row.status] }))
          return
        }
        if (row?.kind === 'card') {
          selectBoardCard(row.card.id)
          setBoardExpanded(true)
          return
        }
        if (boardExpanded && boardCard) {
          const action = boardActions(boardCard, board?.data)[click.y - boardActionStartY]
          if (action) {
            if (action === 'reject') {
              setReason('')
              setBoardError('')
              setFocus('board_reject_input')
            } else void moveBoard(boardCard, action)
          }
        }
      }
      return
    }
    if (menuHeight && key.escape) return composer.clear()
    if (editing && typing && key.escape) return live.clear()
    if (editing && sending && (key.escape || (key.ctrl && input === 'c'))) {
      setActivity('正在中断')
      void client.request(sessionPath + '/cancel', {}).catch(error => {
        setActivity('')
        setEngineError(message(error))
      })
      return
    }
    if (key.ctrl && input === 'c') return exit()
    if (focus === 'agent_picker') {
      if (key.tab) return page(tab + 1)
      if (key.escape || input === 'm') { setEngineError(''); setFocus('nav') }
      else if (key.upArrow || input === 'k') setCursor(clamp(cursor - 1, presets.length - 1))
      else if (key.downArrow || input === 'j') setCursor(clamp(cursor + 1, presets.length - 1))
      else if (key.return && presets[cursor]) void switchEngine({ driver: 'acp', cliPreset: presets[cursor]! })
      return
    }
    if (focus === 'help_overlay') {
      if (key.escape || input === '?') setFocus('nav')
      if (input === 'q') exit()
      return
    }
    if (sidebar && focus === 'nav' && tab === 0) {
      if (key.upArrow || input === 'k') return setSidebarCursor(value => clamp(value - 1, sidebarEntries.length - 1))
      if (key.downArrow || input === 'j') return setSidebarCursor(value => clamp(value + 1, sidebarEntries.length - 1))
      if (key.return) {
        const entry = sidebarEntries[sidebarCursor]
        if (entry?.kind === 'project') setCollapsedProjects(value => ({ ...value, [entry.cwd]: !value[entry.cwd] }))
        else if (entry) void openSession(entry.id).catch(error => setEngineError(message(error)))
        return
      }
      if (key.escape) { setSidebar(false); return }
    }
    if (tab === 0 && (key.pageUp || key.pageDown)) {
      const next = clamp(start + (key.pageUp ? -limit : limit), total - limit)
      return setScroll(next >= total - limit ? null : next)
    }
    if (focus === 'reject_input' || focus === 'board_reject_input') {
      if (key.tab || decision.current || boardBusy) return
      if (key.escape) {
        setFocus('nav')
        if (focus === 'board_reject_input') setBoardError('')
        else setDecisionError('')
        setReason('')
      }
      else if (key.return) {
        if (!reason.trim()) (focus === 'board_reject_input' ? setBoardError : setDecisionError)('驳回理由不能为空')
        else if (focus === 'board_reject_input') {
          if (boardCard) {
            void moveBoard(boardCard, 'reject', reason.trim())
            setFocus('nav')
            setReason('')
          }
        } else void decide(rejectId, 'rejected')
      } else {
        if (key.backspace || key.delete) setReason(value => [...value].slice(0, -1).join(''))
        else if (!key.ctrl && !key.meta && input && !/[\x00-\x1f\x7f]/.test(input)) setReason(value => value + input)
        if (focus === 'board_reject_input') setBoardError('')
        else setDecisionError('')
      }
      return
    }
    if (key.tab && !menuHeight) return page(tab + (key.shift ? -1 : 1))
    if (editing) {
      if (key.escape) return setFocus('nav')
      if (key.return && !key.shift && !key.meta && !menuHeight) return void send()
      return composer.edit(input, key)
    }
    if (/^[1-6]$/.test(input)) page(Number(input) - 1)
    else if (input === 'q') exit()
    else if (input === 'm') { setCursor(0); setEngineError(''); setFocus('agent_picker') }
    else if (input === 'h' && tab === 0) { setSidebar(value => !value); setSidebarCursor(0); setFocus('nav') }
    else if (input === '?') setFocus('help_overlay')
    else if (input === 'r') { reload(); if (stream.status !== '已连接') reconnect() }
    else if (tab === 0 && (input === 'i' || key.return)) setFocus('chat_input')
    else if (tab === 5 && boardCard && !boardBusy && (input === 's' || input === 'b' || input === 'v' || input === 'a' || input === 'x')) {
      const action = input === 's' ? 'todo' : input === 'b' ? 'backlog' : input === 'v' ? 'review' : input === 'a' ? 'approve' : 'reject'
      if (!boardActions(boardCard, board?.data).includes(action)) return
      if (action === 'reject') {
        setReason('')
        setBoardError('')
        setFocus('board_reject_input')
      } else void moveBoard(boardCard, action)
    } else if (tab === 5 && boardCard && key.return) setBoardExpanded(value => !value)
    else if (tab === 2 && approval && !deciding && (input === 'a' || input === 'x')) {
      if (input === 'a') void decide(approval.id, 'approved')
      else { setRejectId(approval.id); setReason(''); setDecisionError(''); setFocus('reject_input') }
    } else {
      const delta = key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : 0
      if (!delta) return
      if (tab === 1 && task) selectTask(taskRows[clamp(ti + delta, taskRows.length - 1)]!.id)
      else if (tab === 2 && approval) selectApproval(pending[clamp(ai + delta, pending.length - 1)]!.id)
      else if (tab === 5 && boardCards.length) {
        const current = Math.max(0, boardCards.findIndex(card => card.id === boardCardId))
        const next = boardCards[clamp(current + delta, boardCards.length - 1)]!
        selectBoardCard(next.id)
        setBoardExpanded(false)
        const rowIndex = boardRows.findIndex(row => row.kind === 'card' && row.card.id === next.id)
        setScroll(clamp(rowIndex - Math.floor(boardListLimit / 2), boardRows.length - boardListLimit))
      }
      else {
        const next = clamp(start + delta, total - limit)
        setScroll(tab !== 4 && next >= total - limit ? null : next)
      }
    }
  }
  // Keep the input listener in sync with the displayed frame at commit time.
  const handler = useRef(handleKey)
  useLayoutEffect(() => { handler.current = handleKey })
  useInput(useCallback((input, key) => handler.current(input, key), []))

  const reportedMode = health?.data?.mode
  const serviceMode = reportedMode === 'prod' || reportedMode === 'dev' ? reportedMode : mode
  const connection = errors.some(e => e && /^HTTP 40[13]\b/.test(e)) ? '鉴权失败' : health?.error ? '离线' :
    health?.data && stream.status === '已连接' ? '在线' : '重连中'
  const navHint = ['Enter/i 输入对话 · ↑↓/jk 滚动', '↑↓/jk 选任务', '↑↓/jk 选审批 · a 批准 · x 驳回', '↑↓/jk 滚动', '↑↓/jk 滚动'][tab]
  const boardVisibleRows = boardRows.slice(start, start + boardListLimit)
  const hints = { agent_picker: '↑↓/jk 选预设 · Enter 切换 · Esc 退出', chat_input: menuHeight
      ? '↑↓ 选择 · Tab 补全 · Esc 关闭'
    : 'Enter 发送 · Ctrl+J 换行 · ↑↓ 历史 · / 命令 · Tab 切页' + (sending ? '' : ' · Esc 导航'),
    reject_input: 'Enter 提交驳回 · Esc 取消 · Ctrl+C 退出', board_reject_input: 'Enter 提交退回 · Esc 取消 · Ctrl+C 退出',
    help_overlay: '?/Esc 关闭帮助 · q/Ctrl+C 退出',
    nav: (tab === 5 ? '↑↓/jk 选卡片 · Enter 展开 · s 开始 · b 待排期 · v 审核 · a 通过 · x 退回' : navHint) +
      ' · 1-6/Tab 切页 · h 会话侧栏 · m 切引擎 · r 刷新 · ? 帮助 · q 退出' }
  const engineColor = !runtime?.data ? undefined : !runtime.data.available || !runtime.data.runtime ? 'yellow' :
    runtime.data.runtime.driver === 'pi' ? 'green' : 'cyan'
  const sidebarWidth = Math.min(34, Math.max(1, width - 12), Math.max(24, Math.floor(width * 0.28)))
  const boardStartY = 5 + Number(errors.length > 0)
  const boardActionStartY = boardStartY + boardVisibleRows.length + 6 + Number(!!boardCard?.note)
  return <Box flexDirection="column" height={height} paddingRight={1}>
    <Text wrap="truncate-end"><Text bold color="cyan">Hitch [{serviceMode}] </Text>
      {client.ssh && <Text>{client.ssh.target}  </Text>}
      <Text color={connection === '在线' ? 'green' : connection === '重连中' ? 'yellow' : 'red'}>{connection}</Text>
      {'  '}<Text color={engineColor}>{engineLabel(runtime?.data)}</Text>
      {switching && <Text color="yellow"> 切换中…</Text>}
      <Text color={pending.length ? 'yellow' : undefined}>  待审批: {approvals?.data ? pending.length : '…'}</Text>
      <Text dimColor>  {sessionId ?? 'default'}{!client.ssh && '  ' + client.base.origin}</Text>
    </Text>
    {!editing && <Text wrap="truncate-end">{tabs.map((name, i) => <Text key={name} bold={i === tab} color={i === tab ? 'cyan' : undefined} dimColor={i !== tab}>
      {i === tab ? '▸' : ' '}[{i + 1}] {name} </Text>)}</Text>}
    <Box flexDirection="row" flexGrow={1} overflow="hidden">
      {sidebar && <Box width={sidebarWidth} borderStyle="single" borderColor="gray" flexDirection="column" overflow="hidden" paddingX={1}>
        <Text bold color="cyan">会话</Text>
        <Text dimColor wrap="truncate-end">h 关闭 · ↑↓ 选择 · Enter 打开</Text>
        {!sessionRows?.data?.length && <Text dimColor>{sessionRows?.error ? '会话列表不可用' : '加载会话…'}</Text>}
        {sidebarEntries.map((entry, index) => {
          const selected = index === sidebarCursor
          if (entry.kind === 'project') return <Text key={'project-' + entry.cwd} backgroundColor={selected ? '#203b34' : undefined} color={selected ? 'cyan' : undefined} bold={selected} wrap="truncate-end">
            {collapsedProjects[entry.cwd] ? '▸' : '▾'} {projectName(entry.cwd)}
          </Text>
          return <Text key={entry.id} backgroundColor={selected ? '#203b34' : undefined} color={entry.id === sessionId ? 'green' : undefined} wrap="truncate-end">
            {selected ? '› ' : '  '}{entry.attention_state === 'working' ? '◌ ' : entry.attention_state === 'blocked' ? '! ' : '· '}{entry.title || entry.id}
          </Text>
        })}
      </Box>}
      <Box borderStyle="single" borderLeft={false} borderRight={false} borderBottom={tab !== 0} borderColor="gray" flexDirection="column" flexGrow={1} overflow="hidden">
      {errors.length > 0 && <Text color="red" wrap="truncate-end">{[...new Set(errors)].join(' · ')} · 按 r 重试</Text>}
      {focus === 'agent_picker' ? <Text>{runtime?.data && engineSummary(runtime.data)}{'\n'}{presets.map((p,i) => (i === cursor ? '▸ ' : '  ') + p + (runtime?.data?.runtime?.driver === 'acp' && runtime.data.runtime.cliPreset === p ? ' ✓' : '')).join('\n')}</Text> : focus === 'help_overlay' ? <Text>快捷键帮助 · h 打开会话侧栏 · m 切换 ACP 预设 · /agent 查看或切换 ACP/Pi{'\n'}1–6 / Tab / Shift+Tab 切页 · r 刷新 · q / Ctrl+C 退出{'\n'}Enter/i 对话 · Esc 返回导航 · ↑↓/jk 选择或滚动{'\n'}看板页支持 Enter 展开 · s 开始 · b 待排期 · v 审核 · a 通过 · x 退回{'\n'}a 批准 · x 输入驳回理由 · Enter 提交{'\n'}Ctrl+J 换行 · ↑↓ 历史 · ←→ 编辑 · Ctrl+A/E 首尾 · Ctrl+D 向后删 · Ctrl+U/K 删除前/后文{'\n'}PgUp/PgDn 翻页 · Esc 中断当前回复 · 输入 / 查看命令</Text> :
        tab === 0 ? <>
          <Box flexDirection="column" flexGrow={1} overflow="hidden">
            {!transcript.length && <Text dimColor>  输入问题或描述一个开发任务，按 / 查看命令。</Text>}
            {transcript.slice(start, start + limit).map((entry, i) => {
              if (!entry) return <Box key={start + i} height={1} />
              const { prefix, color, row, user } = entry
              const content = <Text key={start + i} wrap="truncate-end" color={user ? '#eaf1f8' : undefined}>
                <Text bold color={color}>{prefix}</Text>{spans(row)}</Text>
              return user ? <Box key={start + i} backgroundColor="#202d3b" paddingLeft={1}>{content}</Box> : content
            })}
          {sending && <Working activity={activity} writing={!!live.text && !thought.length && !activity} />}
          {thought.map((row, i) => <Text key={'thought-' + i} dimColor wrap="truncate-end">{'  │ '}{spans(row)}</Text>)}
        </Box>
          {scroll !== null && <Text dimColor>  ↑ 正在查看历史 · PgDn 返回最新消息</Text>}
          <Box borderStyle="single" borderColor={editing ? 'cyan' : 'gray'} borderLeft={false} borderRight={false} flexDirection="column" flexShrink={0}>
            {composer.rows.slice(inputStart, inputStart + inputHeight).map((row, i) => <Text key={i} wrap="truncate-end">
              <Text bold color="cyan">{i ? '  ' : '› '}</Text>{spans(row.filter(span => editing || !span.color))}
              {!editing && !i && <Text dimColor> [按 Enter/i 输入]</Text>}
            </Text>)}
          </Box>
          {composer.menu.slice(menuStart, menuStart + menuHeight).map(([name, help], i) => {
            const active = i + menuStart === composer.choice
            return <Text key={name} wrap="truncate-end" color={active ? 'cyan' : undefined} bold={active}>
              {active ? '› ' : '  '}{name.padEnd(12)}{help}
            </Text>
          })}
        </> : tab === 1 ? <Box flexDirection={wide ? 'row' : 'column'}>
          <Box flexDirection="column" width={wide ? '38%' : '100%'}>
            {!task && <Text dimColor>{tasks?.data ? '暂无任务' : '加载任务…'}</Text>}
            {taskRows.slice(listStart, listStart + listLimit).map(t => <Text key={t.id} wrap="truncate-end">
              {task?.id === t.id ? '▸' : ' '} <Text color={color(t.status)}>{t.status}</Text> {t.id.slice(0, 8)} {t.current_stage} {t.playbook_id ?? t.assigned_role_id ?? '-'} {t.title}</Text>)}
          </Box>
          <Box flexDirection="column" width={wide ? '62%' : '100%'}>
            {detail?.data ? <TaskPane detail={detail.data} remote={client.remote} height={wide ? limit : detailHeight}/> : task && <Text dimColor>加载详情…</Text>}
          </Box>
        </Box> : tab === 2 ? <>
          {!approval && <Text dimColor>{approvals?.data ? '当前无待审批项' : '加载审批…'}</Text>}
          {approvalRows.map(a => <Text key={a.id} wrap="truncate-end">
            {approval?.id === a.id ? '▸' : ' '} [{a.source}] {a.action_summary} · task: {a.task_id ?? 'main-agent'} · {Math.floor((Date.now() - a.created_at) / 60000)}m</Text>)}
          {approval && <><Text wrap="truncate-end">{approval.action_summary} · {approval.id}</Text><Text dimColor wrap="truncate-end">{approval.payload_json}</Text></>}
          {focus === 'reject_input' && <Text color="cyan" wrap="truncate-end">驳回理由 ({rejectId}): {reason}█</Text>}
          {deciding && <Text color="yellow">提交中...</Text>}
          {decisionError && <Text color="red">{decisionError}</Text>}
        </> : tab === 3 ? <>
          <Text>{stream.status} · afterSeq: {stream.rows.at(-1)?.seq ?? 0} · {stream.rows.length}/200</Text>
          {!stream.rows.length && <Text dimColor>等待 Daemon 事件流...</Text>}
          {stream.rows.slice(start, start + limit).map(e => <Text key={e.seq} wrap="truncate-end">#{e.seq} {clock(e.created_at)} {e.event_type} {e.task_id ?? '-'} {e.payload_json}</Text>)}
        </> : tab === 4 ? <>
          {health?.data && <Text wrap="truncate-end">PID {health.data.pid} · 运行 {Math.floor(health.data.uptimeMs / 1000)}s · 调度器 {health.data.scheduler.active}/{health.data.scheduler.maxConcurrent} (排队 {health.data.scheduler.queued})</Text>}
          {!nodes?.data?.length && <Text dimColor>{nodes?.data ? '暂无已注册节点' : '加载节点…'}</Text>}
          {nodes?.data?.slice(start, start + limit).map(n => <Text key={n.id} wrap="truncate-end"><Text color={n.status === 'online' ? 'green' : 'red'}>{n.status}</Text> {n.id} {n.tags.join(',') || '-'} {n.activeRuns}/{n.maxConcurrency} {clock(n.lastHeartbeat)}</Text>)}
        </> : <>
          <Text bold color="cyan">任务看板 · {boardCards.length} 张卡片</Text>
          {!board?.data && <Text dimColor>{board?.error ? '看板不可用' : '加载看板…'}</Text>}
          {board?.data && !boardCards.length && <Text dimColor>暂无卡片，可使用 hitch board add 创建。</Text>}
          {boardVisibleRows.map((row, index) => row.kind === 'lane' ?
            <Text key={'lane-' + row.status} bold color="cyan" backgroundColor={collapsedBoardLanes[row.status] ? undefined : '#17232b'} wrap="truncate-end">
              {collapsedBoardLanes[row.status] ? '▸' : '▾'} {row.label} · {row.count}
            </Text> :
            <Text key={row.card.id} backgroundColor={row.card.id === boardCardId ? '#203b34' : undefined} color={row.card.id === boardCardId ? 'green' : undefined} wrap="truncate-end">
              {row.card.id === boardCardId ? '› ' : '  '}<Text color={color(row.card.status)}>{boardStatusLabel[row.card.status]}</Text> {row.card.id.slice(0, 8)} {row.card.title}
            </Text>)}
          {boardExpanded && boardCard && <>
            <Text bold color="cyan">详情 · {boardStatusLabel[boardCard.status]}</Text>
            <Text wrap="truncate-end">标题：{boardCard.title}</Text>
            <Text wrap="truncate-end">项目：{boardCard.repo_path}</Text>
            <Text wrap="truncate-end">状态：{boardStatusLabel[boardCard.status]} · v{boardCard.version}</Text>
            <Text wrap="truncate-end">目标：{boardCard.goal_md.replace(/\s+/g, ' ')}</Text>
            {!!boardCard.note && <Text wrap="truncate-end">备注：{boardCard.note.replace(/\s+/g, ' ')}</Text>}
            <Text bold>操作</Text>
            {boardActions(boardCard, board?.data).map(action => <Text key={action} color="cyan" wrap="truncate-end">
              {'  '}[{action === 'todo' ? 's' : action === 'backlog' ? 'b' : action === 'review' ? 'v' : action === 'approve' ? 'a' : 'x'}] {boardActionLabel[action]}
            </Text>)}
          </>}
          {focus === 'board_reject_input' && <Text color="cyan" wrap="truncate-end">退回原因：{reason}█</Text>}
          {boardBusy && <Text color="yellow">看板操作提交中…</Text>}
        </>}
      </Box>
    </Box>
    <Text dimColor wrap="truncate-end">{editing && switchingSession ? '正在切换会话，完成后按 Enter 发送' : hints[focus]}</Text>
  </Box>
}

export async function startTui(client: Client, mode: string, stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream) {
  // Ink 6.8's relative incremental cursor drifts on trailing newlines. Take complete
  // frames and position changed rows absolutely inside the alternate screen.
  const screenReader = process.env.INK_SCREEN_READER === 'true'
  let previous: string[] = []
  const frames = Object.assign(new Writable({
    decodeStrings: false,
    write(frame: string, _encoding, done) {
      if (!frame.includes('\n')) return void stdout.write(frame, done)
      const lines = frame.split('\n').slice(0, stdout.rows - 1)
      let changes = previous.length ? '' : '\x1b[2J'
      for (let i = 0; i < Math.max(previous.length, lines.length); i++) {
        if (lines[i] !== previous[i]) changes += `\x1b[${i + 1};1H${lines[i] ?? ''}\x1b[K`
      }
      previous = lines
      if (changes) stdout.write(changes, done)
      else done()
    },
  }), { columns: stdout.columns, rows: stdout.rows, isTTY: true })
  function resize() {
    previous = []
    frames.columns = stdout.columns
    frames.rows = stdout.rows
    frames.emit('resize')
  }
  if (!screenReader) stdout.on('resize', resize)
  stdout.write('\x1b[?1049h\x1b[H\x1b[?25l' + (!screenReader ? '\x1b[?1000h\x1b[?1006h' : ''))
  try {
    const output = screenReader ? stdout : frames as unknown as NodeJS.WriteStream
    const app = render(<Tui client={client} mode={mode}/>, { stdin, stdout: output, exitOnCtrlC: false, debug: !screenReader })
    const unmount = () => app.unmount()
    client.ssh?.signal.addEventListener('abort', unmount, { once: true })
    try { await app.waitUntilExit() } finally {
      client.ssh?.signal.removeEventListener('abort', unmount)
      app.cleanup()
    }
  } finally {
    stdout.off('resize', resize)
    frames.end()
    stdout.write((!screenReader ? '\x1b[?1006l\x1b[?1000l' : '') + '\x1b[?25h\x1b[?1049l')
  }
}

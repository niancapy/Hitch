import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react'
import { Box, Text, render, useApp, useInput, useStdout, type Key } from 'ink'
import type { Approval, Task, MainAgentRuntimeResponse, MainAgentRuntime } from '@hitch/shared'
import type { Client } from './client.js'
import { TaskPane, type Detail } from './task-pane.js'
import { message, useEvents, useResource } from './tui-data.js'

import { parseArgs } from 'node:util'
import { chatCommand } from './chat-command.js'
import { agentFlags, agentTarget, engineLabel, engineSummary } from './agent.js'

type Focus = 'agent_picker' | 'chat_input' | 'reject_input' | 'help_overlay' | 'nav'
type Pending = Omit<Approval, 'task_id'> & { task_id: string | null }
type Worker = { id: string; status: string; tags: string[]; lastHeartbeat: number; activeRuns: number; maxConcurrency: number }
type Health = { pid: number; uptimeMs: number; scheduler: { active: number; queued: number; maxConcurrent: number } }
type ChatLine = { who: '你' | 'Hitch' | '错误'; text: string }
const tabs = ['对话', '任务', '审批', '事件', '节点']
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
  const [refresh, reload] = useReducer(n => n + 1, 0)
  const [retry, reconnect] = useReducer(n => n + 1, 0)
  const stream = useEvents(client, retry)
  const revision = refresh + stream.revision
  const health = useResource<Health>(client, '/health', refresh)
  const approvals = useResource<Pending[]>(client, '/api/approvals', revision)
  const tasks = useResource<Task[]>(client, tab === 1 ? '/api/tasks' : undefined, revision)
  const nodes = useResource<Worker[]>(client, tab === 4 ? '/api/nodes' : undefined, refresh)
  const [taskId, selectTask] = useState('')
  const [approvalId, selectApproval] = useState('')
  const taskRows = tasks?.data ?? [], pending = approvals?.data ?? []
  const ti = Math.max(0, taskRows.findIndex(t => t.id === taskId))
  const ai = Math.max(0, pending.findIndex(a => a.id === approvalId))
  const task = taskRows[ti], approval = pending[ai]
  const detail = useResource<Detail>(client, task && '/api/tasks/' + encodeURIComponent(task.id), revision)
  const [chat, setChat] = useState<ChatLine[]>([])
  const [draft, setDraft] = useState('')
  const [reason, setReason] = useState('')
  const [rejectId, setRejectId] = useState('')
  const [decisionError, setDecisionError] = useState('')
  const [pendingPrompts, setPending] = useState(0)
  const sending = pendingPrompts > 0
  const selected = useRef<string | undefined>(undefined)
  const [deciding, setDeciding] = useState(false)
  const prompt = useRef(new AbortController())
  const [sessionId, setSessionId] = useState<string>()
  const sessions = '/api/main-agent/sessions'
  const sessionPath = sessions + '/' + encodeURIComponent(sessionId ?? 'default')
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
  const masked = (text: string) => /^\s*\/agent(?:\s|$)/.test(text) ? text.replace(/(--api-key(?:=|\s+))\S+/g, '$1***') : text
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
  async function send() {
    const text = draft.trim()
    if (!text) return
    if (/^\/agent(?:\s|$)/.test(text)) {
      if (switching) return
      setDraft('')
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
    setDraft('')
    setScroll(null)
    setChat(lines => [...lines, { who: '你', text }])
    try {
      const command = chatCommand(text)
      if (command?.kind === 'list') {
        const rows = await client.request<{ attention_state: string; id: string; title: string }[]>(sessions)
        setChat(lines => [...lines, { who: 'Hitch', text: rows.map(row => `[${row.attention_state.toUpperCase()}] ${row.id} ${row.title}`).join('\n') || '暂无会话' }])
        return
      }
      if (command?.kind === 'new' || command?.kind === 'use') {
        const id = command.kind === 'use' ? command.id : (await client.request<{ id: string }>(sessions, command.body)).id
        await client.request(`${sessions}/${encodeURIComponent(id)}/read`, {})
        selected.current = id
        setSessionId(id)
        setChat([{ who: 'Hitch', text: '当前会话 ' + id }])
        return
      }
      if (command?.kind === 'promote') {
        const task = await client.request<{ taskId: string }>(sessionPath + '/promote', { playbookId: command.playbookId })
        setChat(lines => [...lines, { who: 'Hitch', text: 'Task ' + task.taskId }])
        return
      }
      setPending(count => count + 1)
      const reply = await client.request<{ text: string; errorMessage?: string; position?: number }>('/api/main-agent/prompt',
        { sessionId, text: command?.text ?? text, deliveryMode: command?.kind }, stop.signal).finally(() => setPending(count => count - 1))
      if (selected.current !== sessionId) return
      if (reply.errorMessage) throw new Error(reply.errorMessage)
      setChat(lines => [...lines, { who: 'Hitch', text: reply.position ? `已排队 #${reply.position}` : reply.text }])
    } catch (error) {
      if (!stop.signal.aborted && selected.current === sessionId) setChat(lines => [...lines, { who: '错误', text: message(error) }])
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

  const height = stdout.rows || 24, width = stdout.columns || 100
  const limit = Math.max(6, height - 10), wide = width >= 100
  const history = chat.flatMap(line => line.text.split(/\r?\n/).map(text => ({ who: line.who, text })))
  const total = tab === 0 ? history.length : tab === 3 ? stream.rows.length : nodes?.data?.length ?? 0
  const start = clamp(scroll ?? (tab === 4 ? 0 : total), total - limit)
  function page(next: number) {
    setTab((next + tabs.length) % tabs.length)
    setFocus('nav')
    setScroll(null)
  }
  function handleKey(input: string, key: Key) {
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
    if (focus === 'reject_input' && key.tab) return
    if (key.tab) return page(tab + (key.shift ? -1 : 1))
    if (focus !== 'nav') {
      const rejecting = focus === 'reject_input'
      if (rejecting && decision.current) return
      if (key.escape) {
        if (!rejecting && (sending || runtime?.data?.running)) void client.request(sessionPath + '/cancel', {}).catch(error => setEngineError(message(error)))
        setFocus('nav')
        if (rejecting) { setDecisionError(''); setReason('') }
      } else if (key.return) {
        if (!rejecting) void send()
        else if (reason.trim()) void decide(rejectId, 'rejected')
        else setDecisionError('驳回理由不能为空')
      } else {
        const edit = rejecting ? setReason : setDraft
        if (key.backspace || key.delete) edit(value => [...value].slice(0, -1).join(''))
        else if (!key.ctrl && !key.meta && input && !/[\x00-\x1f\x7f]/.test(input)) edit(value => value + input)
        if (rejecting) setDecisionError('')
      }
      return
    }
    if (/^[1-5]$/.test(input)) page(Number(input) - 1)
    else if (input === 'q') exit()
    else if (input === 'm') { setCursor(0); setEngineError(''); setFocus('agent_picker') }
    else if (input === '?') setFocus('help_overlay')
    else if (input === 'r') { reload(); if (stream.status !== '已连接') reconnect() }
    else if (tab === 0 && (input === 'i' || key.return)) setFocus('chat_input')
    else if (tab === 2 && approval && !deciding && (input === 'a' || input === 'x')) {
      if (input === 'a') void decide(approval.id, 'approved')
      else { setRejectId(approval.id); setReason(''); setDecisionError(''); setFocus('reject_input') }
    } else {
      const delta = key.downArrow || input === 'j' ? 1 : key.upArrow || input === 'k' ? -1 : 0
      if (!delta) return
      if (tab === 1 && task) selectTask(taskRows[clamp(ti + delta, taskRows.length - 1)]!.id)
      else if (tab === 2 && approval) selectApproval(pending[clamp(ai + delta, pending.length - 1)]!.id)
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

  const errors = [engineError, runtime?.error, health?.error, approvals?.error, tasks?.error, detail?.error, nodes?.error, stream.error].filter(Boolean)
  const connection = errors.some(e => e?.startsWith('HTTP 401')) ? '鉴权失败' : health?.error ? '离线' :
    health?.data && stream.status === '已连接' ? '在线' : '重连中'
  const listLimit = wide ? limit : Math.min(6, Math.ceil(limit / 3))
  const listStart = Math.max(0, ti - listLimit + 1)
  const navHint = ['Enter/i 输入对话 · ↑↓/jk 滚动', '↑↓/jk 选任务', '↑↓/jk 选审批 · a 批准 · x 驳回', '↑↓/jk 滚动', '↑↓/jk 滚动'][tab]
  const hints = { agent_picker: '↑↓/jk 选预设 · Enter 切换 · Esc 退出', chat_input: 'Enter 发送 · Esc 返回导航 · Tab 切页 · Ctrl+C 退出',
    reject_input: 'Enter 提交驳回 · Esc 取消 · Ctrl+C 退出', help_overlay: '?/Esc 关闭帮助 · q/Ctrl+C 退出',
    nav: navHint + ' · 1-5/Tab 切页 · m 切引擎 · r 刷新 · ? 帮助 · q 退出' }
  const engineColor = !runtime?.data ? undefined : !runtime.data.available || !runtime.data.runtime ? 'yellow' :
    runtime.data.runtime.driver === 'pi' ? 'green' : 'cyan'
  return <Box flexDirection="column" height={height}>
    <Text wrap="truncate-end"><Text bold color="cyan">Hitch [{mode}] </Text>
      <Text color={connection === '在线' ? 'green' : connection === '重连中' ? 'yellow' : 'red'}>{connection}</Text>
      {'  '}<Text color={engineColor} dimColor={!runtime?.data}>{engineLabel(runtime?.data)}</Text>{(switching || runtime?.data?.running) && <Text color="yellow"> {switching ? '切换中…' : '运行中'}</Text>}  {client.base.origin}  <Text bold={!!pending.length} color={pending.length ? 'yellow' : undefined}>待审批: {approvals?.data ? pending.length : '…'}</Text></Text>
    <Text wrap="truncate-end">{tabs.map((name, i) => <Text key={name} bold={i === tab} color={i === tab ? 'cyan' : undefined} dimColor={i !== tab}>
      {i === tab ? '▸' : ' '}[{i + 1}] {name} </Text>)}</Text>
    <Box borderStyle="single" borderLeft={false} borderRight={false} flexDirection="column" flexGrow={1} overflow="hidden">
      {errors.length > 0 && <Text color="red" wrap="truncate-end">{[...new Set(errors)].join(' · ')} · 按 r 重试</Text>}
      {focus === 'agent_picker' ? <Text>{runtime?.data && engineSummary(runtime.data)}{'\n'}{presets.map((p,i) => (i === cursor ? '▸ ' : '  ') + p + (runtime?.data?.runtime?.driver === 'acp' && runtime.data.runtime.cliPreset === p ? ' ✓' : '')).join('\n')}</Text> : focus === 'help_overlay' ? <Text>快捷键帮助 · m 切换 ACP 预设 · /agent 查看或切换 ACP/Pi{'\n'}1–5 / Tab / Shift+Tab 切页 · r 刷新 · q / Ctrl+C 退出{'\n'}Enter/i 对话 · Esc 返回导航 · ↑↓/jk 选择或滚动{'\n'}a 批准 · x 输入驳回理由 · Enter 提交</Text> :
        tab === 0 ? <>
          <Box flexDirection="column" flexGrow={1}>
            {!history.length && <Text dimColor>输入消息并按 Enter 发送给 Main Agent（按 Esc 切回全局导航）</Text>}
            {history.slice(start, start + limit).map((line, i) => <Text key={start + i} wrap="truncate-end">
              <Text bold color={line.who === '错误' ? 'red' : line.who === '你' ? 'cyan' : 'green'}>{line.who} </Text>{line.text}</Text>)}
            {sending && <Text color="yellow">Hitch 正在思考...</Text>}
          </Box>
          <Text wrap="truncate-end" color={focus === 'chat_input' ? 'cyan' : undefined}>{focus === 'chat_input' ? '[输入态]' : '[按 Enter/i 输入]'} › {masked(draft)}{focus === 'chat_input' && '█'}</Text>
        </> : tab === 1 ? <Box flexDirection={wide ? 'row' : 'column'}>
          <Box flexDirection="column" width={wide ? '38%' : '100%'}>
            {!task && <Text dimColor>{tasks?.data ? '暂无任务' : '加载任务…'}</Text>}
            {taskRows.slice(listStart, listStart + listLimit).map(t => <Text key={t.id} wrap="truncate-end">
              {task?.id === t.id ? '▸' : ' '} <Text color={color(t.status)}>{t.status}</Text> {t.id.slice(0, 8)} {t.current_stage} {t.playbook_id ?? t.assigned_role_id ?? '-'} {t.title}</Text>)}
          </Box>
          <Box flexDirection="column" width={wide ? '62%' : '100%'}>
            {detail?.data ? <TaskPane detail={detail.data} height={wide ? limit : limit - listLimit}/> : task && <Text dimColor>加载详情…</Text>}
          </Box>
        </Box> : tab === 2 ? <>
          {!approval && <Text dimColor>{approvals?.data ? '当前无待审批项' : '加载审批…'}</Text>}
          {pending.slice(Math.max(0, ai - limit + 1), Math.max(ai + 1, limit)).map(a => <Text key={a.id} wrap="truncate-end">
            {approval?.id === a.id ? '▸' : ' '} [{a.source}] {a.action_summary} · task: {a.task_id ?? 'main-agent'} · {Math.floor((Date.now() - a.created_at) / 60000)}m</Text>)}
          {approval && <><Text wrap="truncate-end">{approval.action_summary} · {approval.id}</Text><Text dimColor wrap="truncate-end">{approval.payload_json}</Text></>}
          {focus === 'reject_input' && <Text color="cyan" wrap="truncate-end">驳回理由 ({rejectId}): {reason}█</Text>}
          {deciding && <Text color="yellow">提交中...</Text>}
          {decisionError && <Text color="red">{decisionError}</Text>}
        </> : tab === 3 ? <>
          <Text>{stream.status} · afterSeq: {stream.rows.at(-1)?.seq ?? 0} · {stream.rows.length}/200</Text>
          {!stream.rows.length && <Text dimColor>等待 Daemon 事件流...</Text>}
          {stream.rows.slice(start, start + limit).map(e => <Text key={e.seq} wrap="truncate-end">#{e.seq} {clock(e.created_at)} {e.event_type} {e.task_id ?? '-'} {e.payload_json}</Text>)}
        </> : <>
          {health?.data && <Text wrap="truncate-end">PID {health.data.pid} · 运行 {Math.floor(health.data.uptimeMs / 1000)}s · 调度器 {health.data.scheduler.active}/{health.data.scheduler.maxConcurrent} (排队 {health.data.scheduler.queued})</Text>}
          {!nodes?.data?.length && <Text dimColor>{nodes?.data ? '暂无已注册节点' : '加载节点…'}</Text>}
          {nodes?.data?.slice(start, start + limit).map(n => <Text key={n.id} wrap="truncate-end"><Text color={n.status === 'online' ? 'green' : 'red'}>{n.status}</Text> {n.id} {n.tags.join(',') || '-'} {n.activeRuns}/{n.maxConcurrency} {clock(n.lastHeartbeat)}</Text>)}
        </>}
    </Box>
    <Text dimColor wrap="truncate-end">{hints[focus]}</Text>
  </Box>
}

export async function startTui(client: Client, mode: string, stdin: NodeJS.ReadStream, stdout: NodeJS.WriteStream) {
  stdout.write('\x1b[?1049h')
  try {
    const app = render(<Tui client={client} mode={mode}/>, { stdin, stdout, exitOnCtrlC: false })
    try { await app.waitUntilExit() } finally { app.cleanup() }
  } finally { stdout.write('\x1b[?1049l') }
}

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type ServerResponse } from 'node:http'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { act } from 'react'
import { render, cleanup } from 'ink-testing-library'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Client } from '../src/client.js'
import { messageRows } from '../src/markdown.js'
import { Tui } from '../src/tui.js'
import type { BoardData } from '@hitch/shared'

const gitMock = vi.hoisted(() => ({ wrapper: undefined as string | undefined }))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const realExecFileAsync = promisify(actual.execFile)
  const execFile = ((file: string, args?: readonly string[] | null, ...rest: unknown[]) => {
    if (gitMock.wrapper && file === 'git') {
      return (actual.execFile as (...params: unknown[]) => unknown)(process.execPath, [gitMock.wrapper, ...(args ?? [])], ...rest)
    }
    return (actual.execFile as (...params: unknown[]) => unknown)(file, args, ...rest)
  }) as typeof actual.execFile
  Object.defineProperty(execFile, promisify.custom, {
    value: (file: string, args?: readonly string[] | null, options?: Parameters<typeof realExecFileAsync>[2]) => {
      if (gitMock.wrapper && file === 'git') {
        return realExecFileAsync(process.execPath, [gitMock.wrapper, ...(args ?? [])], options)
      }
      return realExecFileAsync(file, args, options)
    },
  })
  return { ...actual, execFile }
})

let server: ReturnType<typeof createServer>, client: Client
let feed: ServerResponse | undefined
let ids: string[], status: number, auth: boolean
let hold: ((path: string, res: ServerResponse) => boolean) | undefined
let repo: string | undefined, worktree: string | undefined
let boardState: BoardData
const calls: { path: string; body: unknown }[] = []
const task = (id: string) => ({ id, title: 'Task ' + id, status: 'running', current_stage: 'build', assigned_role_id: 'coder', updated_at: 1 })
beforeEach(async () => {
  ids = ['first', 'second']
  feed = undefined
  status = 200
  auth = true
  let runtime: unknown = {driver:'acp',cliPreset:'codex'}
  boardState = { bots: [], roles: [], review_available: true, cards: [{
    id: 'card-one', version: 1, title: 'Build board', goal_md: 'Add a board view', repo_path: '/repo', bot_id: null,
    status: 'backlog', task_id: null, note: '', created_at: 1, updated_at: 1,
  }] }
  calls.length = 0
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const path = req.url!
    calls.push({ path, body: raw && JSON.parse(raw) })
    if (hold?.(path, res)) return
    const json = (value: unknown, code = 200) => res.writeHead(code).end(JSON.stringify(value))
    if (path === '/health') return json({ pid: 123, uptimeMs: 3000, scheduler: { active: 1, queued: 0, maxConcurrent: 4 } })
    if (!auth) return json({ error: 'token required' }, 401)
    if (path.startsWith('/api/events/stream?')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.flushHeaders()
      feed = res
    } else if (path === '/api/main-agent/runtime') {
      if (raw && status !== 200) return json({error: status === 400 ? 'Error: Missing configured model key' : 'cannot switch'},status)
      if (raw) {
        const target = JSON.parse(raw)
        if (target.driver === 'pi') { const {apiKey,...summary} = target.provider; runtime = {driver:'pi',provider:{...summary,hasApiKey:!!apiKey}} }
        else runtime = target
      }
      json({available:true,running:false,runtime,presets:['antigravity','codex'],providerApis:['openai-completions']})
    }
    else if (path === '/api/main-agent/sessions') json([{ id: 'saved', title: 'Saved chat', cwd: '/repo', attention_state: 'idle', updated_at: 1, unread_count: 0, role_id: 'main' }])
    else if (path === '/api/main-agent/sessions/saved?limit=50') json({ session: { id: 'saved', attention_state: 'done' }, queuedPrompts: [], messages: [{ role: 'assistant', content_md: 'saved reply' }] })
    else if (path === '/api/main-agent/sessions/saved/read') json({})
    else if (path === '/api/tasks') json(['one', 'two'].map(task))
    else if (path === '/api/board') json(boardState)
    else if (path.startsWith('/api/board/cards/')) {
      const id = path.split('/').pop()!
      const input = JSON.parse(raw) as { action: string; version: number; note?: string }
      const card = boardState.cards.find(item => item.id === id)!
      const cardStatus = (input.action === 'todo' ? 'todo' : input.action === 'backlog' ? 'backlog' :
        input.action === 'approve' ? 'done' : input.action === 'reject' ? 'changes_requested' : 'reviewing') as BoardData['cards'][number]['status']
      const saved = { ...card, status: cardStatus, note: input.note ?? card.note, version: card.version + 1, updated_at: Date.now() }
      boardState = { ...boardState, cards: boardState.cards.map(item => item.id === id ? saved : item) }
      json(saved)
    }
    else if (path.startsWith('/api/tasks/')) {
      const id = path.split('/').pop()!
      json({ task: { ...task(id), worktree_path: worktree }, runs: [{ id: 'r', role_id: 'author', node_id: 'local', status: 'running' }],
        artifacts: [{ id: 'd', kind: 'diff_summary', title: 'patch', version: 1, content_md: 'diff-' + id }] })
    } else if (path === '/api/approvals') json(ids.map(id => ({ id, source: 'main_agent_tool', task_id: null,
      action_summary: 'Action ' + id, payload_json: '{}', created_at: Date.now() })))
    else if (path.endsWith('/decide')) {
      const id = path.split('/')[3]
      ids = ids.filter(item => item !== id)
      json(status === 409 ? { error: 'already decided' } : {}, status)
    } else if (path === '/api/main-agent/prompt') json(status === 200 ? { text: 'agent reply' } :
      status === 201 ? { errorMessage: 'tool unavailable' } : { error: 'prompt unavailable' }, status === 201 ? 200 : status)
    else if (path === '/api/nodes') json([{ id: 'local', status: 'online', tags: ['linux'], activeRuns: 1, maxConcurrency: 4, lastHeartbeat: 100 }])
    else json({ error: 'unknown' }, 404)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  client = new Client('http://127.0.0.1:' + (server.address() as AddressInfo).port)
})
afterEach(async () => {
  hold = undefined
  gitMock.wrapper = undefined
  cleanup()
  vi.unstubAllEnvs()
  if (repo) rmSync(repo, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
  repo = worktree = undefined
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

function open() {
  const ui = render(<Tui client={client} mode="dev"/>)
  return { frames: ui.frames, frame: ui.lastFrame, async key(input: string) {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    try {
      await act(async () => {
        ui.stdin.write(input)
        // Ink disambiguates standalone Escape on the next event-loop turn.
        await nextTurn()
      })
    } finally { vi.unstubAllGlobals() }
  }, see: (text: string) => vi.waitFor(() => expect(ui.lastFrame()).toContain(text)) }
}
it('aligns Chinese table cells and keeps an unfinished diff literal and safe to display', () => {
  const text = '| 项目 | 结果 |\n|---|---|\n| A | **运行 `test`** |\n```diff\n-old\n+**new**\x1b[2J'
  const rows = messageRows({ who: 'Hitch', text }, 40)
  expect(rows.map(row => row.map(s => s.text).join(''))).toEqual([
    '项目 │ 结果', 'A    │ 运行 test', '╭─ diff', '│ -old', '│ +**new**',
  ])
  expect(rows[1]).toContainEqual({ text: 'test', bold: true, color: 'cyan' })
  expect(rows[3]?.at(-1)?.color).toBe('red')
  expect(rows[4]?.at(-1)?.color).toBe('green')
})

it('interrupts the active session without losing the next draft', async () => {
  let response: ServerResponse | undefined
  hold = (path, res) => {
    if (path.endsWith('/prompt')) response = res
    else if (path === '/api/main-agent/sessions/default/cancel') {
      res.end('{}')
      response!.end(JSON.stringify({ text: '**部分回复**', interrupted: true }))
    } else return false
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key('start')
  await ui.key('\r')
  await vi.waitFor(() => expect(response).toBeDefined())
  await ui.key('继续')
  await ui.key('\x1b')
  await ui.see('已中断')
  expect(ui.frame()).toContain('继续█')
  expect(ui.frame()?.match(/部分回复/g)).toHaveLength(1)
})

it('follows a queued turn until its persisted reply is ready', async () => {
  let done = false
  hold = (path, res) => {
    if (path.endsWith('/prompt')) res.end(JSON.stringify({ status: 'queued', position: 1 }))
    else if (path === '/api/main-agent/sessions/default?limit=50') {
      const messages = [{ role: 'user', content_md: 'follow up' }]
      if (done) messages.push({ role: 'assistant', content_md: '## 队列回复' })
      res.end(JSON.stringify({ session: { attention_state: done ? 'done' : 'working' }, messages, queuedPrompts: [] }))
    } else return false
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key('follow up')
  await ui.key('\r')
  await vi.waitFor(() => expect(calls.some(c => c.path.includes('default?limit=50'))).toBe(true))
  done = true
  feed!.write('data: ' + JSON.stringify({ seq: 1, created_at: Date.now(), task_id: null, run_id: null,
    event_type: 'chat_session_attention_changed', payload_json: JSON.stringify({ sessionId: 'default', attention_state: 'done' }) }) + '\n\n')
  await ui.see('队列回复')
  expect(ui.frame()).not.toMatch(/## 队列回复|已排队|正在处理/)
  expect(ui.frame()?.match(/follow up/g)).toHaveLength(1)
})

it('renders streamed Markdown, tool progress and the final reply once for the active session', async () => {
  let response: ServerResponse | undefined
  hold = (path, res) => {
    if (!path.endsWith('/prompt')) return false
    response = res
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key('explain')
  await ui.key('\r')
  await vi.waitFor(() => expect(response).toBeDefined())
  let seq = 0
  function emit(type: string, payload: object) {
    const row = { seq: ++seq, created_at: Date.now(), task_id: null, run_id: null, event_type: 'chat_session_' + type,
      payload_json: JSON.stringify({ sessionId: 'default', ...payload }) }
    feed!.write('data: ' + JSON.stringify(row) + '\n\n')
  }
  emit('message_chunk', { sessionId: 'other', text: 'unrelated' })
  emit('thought_chunk', { sessionId: 'other', update: { content: { type: 'text', text: 'unrelated' } } })
  emit('thought_chunk', { update: { content: { type: 'text', text: '检查' } } })
  emit('thought_chunk', { update: { content: { type: 'text', text: '现有实现' } } })
  await ui.see('检查现有实现')
  expect(ui.frame()).toContain('思考中')
  expect(ui.frame()).toMatch(/› explain *\n\n. 思考中/)
  expect(ui.frame()).not.toContain('unrelated')
  emit('tool_call', { update: { title: '检查工作树' } })
  await ui.see('检查工作树')
  await ui.key('接着问')
  emit('message_chunk', { text: '## 概览\n- **关键' })
  await ui.see('关键▍')
  expect(ui.frame()).toMatch(/› explain *\n\n• 概览/)
  expect(ui.frame()).not.toContain('**关键')
  emit('message_chunk', { text: '点** 与 `命令`' })
  await ui.see('关键点 与 命令')
  expect(ui.frame()).toContain('正在输出')
  expect(ui.frame()).toContain('命令▍')
  expect(ui.frame()).toContain('接着问█')
  expect(ui.frame()).not.toMatch(/unrelated|检查现有实现|## 概览|\*\*关键点/)
  response!.end(JSON.stringify({ text: '## 概览\n- **关键点** 与 `命令`\n```ts\nconst a = "**literal**"\n```\n[文档](https://example.org)' }))
  await ui.see('https://example.org')
  expect(ui.frame()).toContain('const a = "**literal**"')
  expect(ui.frame()?.match(/关键点/g)).toHaveLength(1)
  expect(ui.frame()).not.toMatch(/正在输出|思考中|▍/)
})

it('reveals a single large reply progressively and lets the next prompt skip the animation', async () => {
  const answer = '开始🧑‍💻' + '逐步输出'.repeat(9) + '最后一句'
  hold = (path, res) => {
    if (!path.endsWith('/prompt')) return false
    res.end(JSON.stringify({ text: answer }))
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key('讲解')
  await ui.key('\r')
  await ui.see('开始🧑‍💻')
  expect(ui.frames.some(frame => frame.includes('开始🧑‍💻') && frame.includes('▍') && !frame.includes('最后一句'))).toBe(true)
  await ui.key('下一题')
  await ui.key('\r')
  await ui.see('最后一句')
  await vi.waitFor(() => expect(ui.frame()?.match(/最后一句/g)).toHaveLength(2))
  expect(ui.frame()).toMatch(/最后一句\n\n *› 下一题 *\n\n• 开始/)
  expect(ui.frame()).not.toContain('▍')
})

it('edits multiline prompts, navigates history, restores the draft and completes slash commands', async () => {
  const ui = open()
  await ui.see('在线')
  await ui.key('开始结束')
  await ui.key('\x1b[D')
  await ui.key('\x1b[D')
  await ui.key('🧑‍💻')
  await ui.key('\x7f')
  await ui.key('\n')
  await ui.key('中间')
  await ui.key('\r')
  await ui.see('agent reply')
  expect(ui.frame()).toMatch(/› 开始 *\n +中间结束 *\n\n• agent reply/)
  expect(calls.find(c => c.path.endsWith('/prompt'))?.body).toEqual({ text: '开始\n中间结束' })
  await ui.key('草稿')
  await ui.key('\x1b[A')
  await ui.see('中间结束█')
  await ui.key('\x1b[B')
  await ui.see('草稿█')
  await ui.key('\x15')
  await ui.key('/he')
  await ui.see('/help')
  await ui.key('\t')
  await ui.see('/help█')
  await ui.key('\r')
  await ui.see('快捷键帮助')
  expect(calls.filter(c => c.path.endsWith('/prompt'))).toHaveLength(1)
})

it.each(['/use next', '/new /repo'])('keeps edits through %s and submits only to the selected session', async command => {
  const sessions = '/api/main-agent/sessions'
  let opening: ServerResponse | undefined, reading: ServerResponse | undefined
  hold = (path, res) => {
    if (path === sessions || path === sessions + '/next?limit=50') opening = res
    else if (path === sessions + '/next/read') reading = res
    else return false
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key(command)
  await ui.key('\r')
  await vi.waitFor(() => expect(opening).toBeDefined())
  await ui.see('正在切换会话')
  await ui.key('新会话')
  await ui.key('\r')
  expect(ui.frame()).toContain('新会话█')
  opening!.end(JSON.stringify({ id: 'next', session: { attention_state: 'idle' }, messages: [], queuedPrompts: [] }))
  await vi.waitFor(() => expect(reading).toBeDefined())
  await ui.key('的草稿')
  await ui.key('\r')
  expect(ui.frame()).toContain('新会话的草稿█')
  reading!.end('{}')
  await vi.waitFor(() => expect(ui.frame()).not.toContain('正在切换会话'))
  expect(ui.frame()).toContain('新会话的草稿█')
  expect(calls.some(c => c.path.endsWith('/prompt'))).toBe(false)
  await ui.key('\r')
  await ui.see('agent reply')
  expect(calls.filter(c => c.path.endsWith('/prompt')).map(c => c.body)).toEqual([
    { sessionId: 'next', text: '新会话的草稿' },
  ])
})

it('keeps the draft and allows resubmission in the current session after a failed switch', async () => {
  let response: ServerResponse | undefined
  hold = (path, res) => {
    if (path !== '/api/main-agent/sessions/missing?limit=50') return false
    response = res
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key('/use missing')
  await ui.key('\r')
  await vi.waitFor(() => expect(response).toBeDefined())
  await ui.key('保留草稿')
  await ui.key('\r')
  response!.writeHead(404).end(JSON.stringify({ error: 'session missing' }))
  await ui.see('session missing')
  expect(ui.frame()).toContain('保留草稿█')
  expect(calls.some(c => c.path.endsWith('/prompt'))).toBe(false)
  await ui.key('\r')
  await ui.see('agent reply')
  expect(calls.filter(c => c.path.endsWith('/prompt')).map(c => c.body)).toEqual([{ text: '保留草稿' }])
})

it('keeps the latest 50 messages when a daemon returns the entire session', async () => {
  const messages = Array.from({ length: 51 }, (_, i) => ({ role: 'assistant', content_md: '消息 #' + i }))
  hold = (path, res) => {
    if (path !== '/api/main-agent/sessions/older?limit=50' && !path.endsWith('/older/read')) return false
    res.end(JSON.stringify({ session: { attention_state: 'done' }, queuedPrompts: [], messages }))
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key('/use older')
  await ui.key('\r')
  await ui.see('消息 #50')
  for (let i = 0; i < 8; i++) await ui.key('\x1b[5~')
  expect(ui.frame()).toContain('消息 #1\n')
  expect(ui.frame()).not.toContain('消息 #0')
})

it('restores formatted history on /use and pages wrapped long lines without truncating the tail', async () => {
  hold = (path, res) => {
    if (!path.startsWith('/api/main-agent/sessions/one')) return false
    res.end(JSON.stringify({ session: { attention_state: 'done' }, queuedPrompts: [],
      messages: [{ role: 'assistant', content_md: '## 开头\n' + '长'.repeat(1500) + '\n> **结尾**' }] }))
    return true
  }
  const ui = open()
  await ui.see('在线')
  await ui.key('/use one')
  await ui.key('\r')
  await ui.see('结尾')
  expect(ui.frame()).not.toMatch(/开头|\*\*结尾/)
  for (let i = 0; i < 6; i++) await ui.key('\x1b[5~')
  await ui.see('开头')
  expect(ui.frame()).not.toContain('## 开头')
})

it('opens the session sidebar, folds projects and opens a selected session', async () => {
  const ui = open()
  await ui.see('在线')
  await ui.key('\x1b')
  await ui.key('h')
  await ui.see('会话')
  await ui.see('Saved chat')
  await ui.key('\r')
  expect(ui.frame()).not.toContain('Saved chat')
  await ui.key('\r')
  await ui.see('Saved chat')
  await ui.key('\x1b[<0;5;6M')
  await ui.see('saved reply')
  expect(calls.map(call => call.path)).toContain('/api/main-agent/sessions/saved/read')
})

it('preserves drafts across navigation and sends literal shortcuts and edited text', async () => {
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('1rq?x')
  await ui.see('1rq?x█')
  await ui.key('\x7f')
  await ui.key('\x1b')
  await ui.see('[按 Enter/i 输入]')
  await ui.key('?')
  await ui.see('快捷键帮助')
  await ui.key('?')
  await ui.key('i')
  await ui.see('1rq?█')
  await ui.key('\r')
  await ui.see('agent reply')
  expect(calls.find(c => c.path.endsWith('/prompt'))?.body).toEqual({ text: '1rq?' })
})
it.each([[409, 'HTTP 409'], [503, 'HTTP 503'], [201, 'tool unavailable']] as const)('shows prompt failure %d', async (code, text) => {
  status = code
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('hello')
  await ui.key('\r')
  await ui.see(text)
})
it('loads selected task details and artifacts, switches both directions and refreshes nodes', async () => {
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\t')
  await ui.see('diff-one')
  await ui.key('j')
  await ui.see('diff-two')
  await ui.see('author@local')
  await ui.see('[diff_summary] patch')
  await ui.key('\x1b[A')
  await ui.see('diff-one')
  await ui.key('1')
  await ui.key('\x1b[Z')
  await ui.see('online local linux 1/4')
  await ui.see('PID 123')
  await ui.key('r')
  await vi.waitFor(() => expect(calls.filter(c => c.path === '/api/nodes')).toHaveLength(2))
})
it('loads the board, expands cards with the mouse and moves them by keyboard', async () => {
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\x1b')
  await ui.key('6')
  await ui.see('任务看板 · 1 张卡片')
  await ui.key('\x1b[<0;5;6M')
  await ui.see('详情 · 待排期')
  await ui.key('s')
  await ui.see('详情 · 待办')
  expect(calls.find(call => call.path === '/api/board/cards/card-one')?.body).toEqual({ version: 1, action: 'todo' })
  await ui.key('\r')
  await ui.key('\x1b[<0;5;5M')
  await ui.see('▸ 待排期 · 0')
  await ui.key('\x1b[<0;5;5M')
  await ui.see('▾ 待排期 · 0')
  await ui.key('\x1b[<0;5;7M')
  await ui.see('详情 · 待办')
})
it('uses the mouse to switch tabs and select task and approval rows', async () => {
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\x1b')
  await ui.key('\x1b[<0;15;2M')
  await ui.see('Task one')
  await ui.key('\x1b[<0;5;4M')
  await ui.see('diff-one')
  await ui.key('\x1b[<0;25;2M')
  await ui.see('Action first')
  await ui.key('\x1b[<0;5;5M')
  await ui.see('Action second')
})
it('approves and rejects the selected IDs with a non-empty reason', async () => {
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\x1b')
  await ui.key('3')
  await ui.see('task: main-agent')
  await ui.key('j')
  await ui.key('a')
  await ui.see('待审批: 1')
  await ui.key('x')
  await ui.key('\r')
  await ui.see('驳回理由不能为空')
  await ui.key('\t')
  await ui.key('q1?')
  await ui.see('q1?█')
  await ui.key('\x1b')
  await ui.key('x')
  await ui.key('revise')
  await ui.key('\r')
  await ui.see('当前无待审批项')
  expect(calls.filter(c => c.path.endsWith('/decide'))).toEqual([
    { path: '/api/approvals/second/decide', body: { status: 'approved', decided_via: 'cli' } },
    { path: '/api/approvals/first/decide', body: { status: 'rejected', decision_note: 'revise', decided_via: 'cli' } },
  ])
})
it('distinguishes authentication failure and refreshes an approval conflict', async () => {
  auth = false
  const ui = open()
  await ui.see('鉴权失败')
  await ui.see('HTTP 401 token required')
  auth = true
  await ui.key('\x1b')
  await ui.key('r')
  await ui.key('3')
  await ui.see('待审批: 2')
  status = 409
  await ui.key('a')
  await ui.see('HTTP 409 already decided')
  await ui.see('待审批: 1')
})
it('bounds the live feed, refreshes the badge, resumes from seq and aborts on quit', async () => {
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\x1b')
  await ui.key('4')
  await ui.see('已连接')
  ids = []
  for (let seq = 1; seq <= 204; seq++) {
    const row = { seq, created_at: 10, task_id: null, run_id: null, event_type: 'updated', payload_json: '{}' }
    feed!.write('data: ' + JSON.stringify(row) + '\n\n')
  }
  await ui.see('#204')
  await ui.see('200/200')
  await ui.see('待审批: 0')
  feed!.end()
  await vi.waitFor(() => expect(calls.map(c => c.path)).toContain('/api/events/stream?afterSeq=204'), { timeout: 3000 })
  const resumed = feed!
  const disconnected = once(resumed, 'close')
  await ui.key('q')
  await disconnected
  expect(resumed.destroyed).toBe(true)
  expect(calls.filter(c => c.path.startsWith('/api/events/stream')).map(c => c.path)).toEqual([
    '/api/events/stream?afterSeq=0', '/api/events/stream?afterSeq=204',
  ])
})

it('finishes an in-flight task list and coalesces SSE refreshes into one follow-up', async () => {
  const lists: ServerResponse[] = []
  hold = (path, res) => {
    if (path !== '/api/tasks') return false
    lists.push(res)
    return true
  }
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\t')
  await vi.waitFor(() => expect(lists).toHaveLength(1))
  // Each badge change proves a new refresh reached the UI while the same list was pending.
  for (const seq of [1, 2, 3]) {
    ids.push(String(seq))
    const event = { seq, created_at: 1, task_id: null, run_id: null, event_type: 'updated', payload_json: '{}' }
    feed!.write('data: ' + JSON.stringify(event) + '\n\n')
    await ui.see('待审批: ' + ids.length)
  }
  expect(lists).toHaveLength(1)
  lists[0]!.end(JSON.stringify([task('initial')]))
  await ui.see('Task initial')
  await vi.waitFor(() => expect(lists).toHaveLength(2))
  lists[1]!.end(JSON.stringify([task('updated')]))
  await ui.see('Task updated')
  expect(lists).toHaveLength(2)
})

it.each([200, 409])('preserves active chat input after a delayed approval returns %d', async code => {
  let reply: ServerResponse | undefined
  hold = (path, res) => {
    if (!path.endsWith('/decide')) return false
    reply = res
    return true
  }
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\x1b')
  await ui.key('3')
  await ui.key('a')
  await vi.waitFor(() => expect(reply).toBeDefined())
  await ui.key('1')
  await ui.key('i')
  await ui.key('draft')
  await ui.see('draft█')
  ids.shift()
  reply!.writeHead(code).end(JSON.stringify(code === 409 ? { error: 'already decided' } : {}))
  await ui.see('待审批: 1')
  await ui.key('q')
  await ui.see('draftq█')
})

it.each(['clean', 'missing main', 'remote', 'remote URL'])('selects the correct Diff source for a %s worktree', async scenario => {
  repo = mkdtempSync(join(tmpdir(), 'hitch-tui-diff-'))
  worktree = scenario === 'remote' ? join(repo, 'absent') : repo
  if (scenario === 'remote URL') vi.spyOn(client, 'remote', 'get').mockReturnValue(true)
  else if (scenario !== 'remote') {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', timeout: 5000 })
    git('init', '-b', scenario === 'clean' ? 'main' : 'feature')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'base')
  }
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\t')
  if (scenario === 'remote' || scenario === 'remote URL') return ui.see('diff-one')
  if (scenario === 'clean') await ui.see('暂无 Diff')
  else {
    await ui.see('Git Diff 错误')
    await ui.see('main...HEAD')
  }
  expect(ui.frames.join('\n')).not.toContain('diff-one')
})

it('renders local changes during SSE refreshes and cancels Git on task switch and exit', async () => {
  repo = worktree = mkdtempSync(join(tmpdir(), 'hitch-tui-live-diff-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', timeout: 5000 })
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'base')
  git('switch', '-c', 'feature')
  writeFileSync(join(repo, 'live-change.txt'), 'change\n')
  git('add', 'live-change.txt')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'change')

  // Hold each Git invocation at the process boundary, then run the real binary in a cross-platform wrapper.
  const pidFile = join(repo, 'pids')
  const wrapper = join(repo, 'git-wrapper.cjs')
  writeFileSync(wrapper, [
    "const fs = require('node:fs')",
    "const { execFileSync } = require('node:child_process')",
    "fs.appendFileSync('pids', process.pid + '\\n')",
    'const timer = setInterval(() => {',
    "  if (!fs.existsSync('release-' + process.pid)) return",
    '  clearInterval(timer)',
    "  execFileSync('git', process.argv.slice(2), { stdio: 'inherit' })",
    '}, 20)',
    '',
  ].join('\n'))
  gitMock.wrapper = wrapper
  const pids = () => existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(Number) : []
  const ui = open()
  await ui.see('待审批: 2')
  await ui.key('\t')
  await vi.waitFor(() => expect(pids()).toHaveLength(1))
  const [first] = pids()
  let seq = 0
  const push = setInterval(() => {
    const event = { seq: ++seq, created_at: 1, task_id: 'one', run_id: null, event_type: 'updated', payload_json: '{}' }
    feed!.write('data: ' + JSON.stringify(event) + '\n\n')
  }, 30)
  const details = () => calls.filter(call => call.path === '/api/tasks/one').length
  try {
    await vi.waitFor(() => expect(details()).toBeGreaterThanOrEqual(4))
    expect(pids()).toEqual([first])
    writeFileSync(join(repo, 'release-' + first), '')
    await ui.see('live-change.txt')
    const visible = ui.frames.findIndex(frame => frame.includes('live-change.txt'))
    const before = details()
    await vi.waitFor(() => expect(details()).toBeGreaterThan(before + 1))
    await vi.waitFor(() => expect(pids()).toHaveLength(2))
    expect(ui.frames.slice(visible).every(frame => frame.includes('live-change.txt'))).toBe(true)
    const inFlight = pids()[1]!
    await ui.key('j')
    await vi.waitFor(() => expect(pids()).toHaveLength(3))
    await vi.waitFor(() => expect(() => process.kill(inFlight, 0)).toThrow(/ESRCH/))
    const next = pids()[2]!
    await ui.key('q')
    await vi.waitFor(() => expect(() => process.kill(next, 0)).toThrow(/ESRCH/))
  } finally { clearInterval(push) }
})
it('switches from the picker and masks Pi credentials in drafts and history', async () => {
  const ui = open(); await ui.see('ACP · codex')
  await ui.key('/agent'); await ui.key('\r'); await ui.see('/agent acp <preset>')
  await ui.key('\x1b'); await ui.key('m'); await ui.see('▸ antigravity'); await ui.key('\r'); await ui.see('已切换 ACP · antigravity')
  await ui.key('i'); await ui.key('/agent pi --model m --base-url https://model.test --api-key offline-sensitive'); await ui.see('***'); await ui.key('\r')
  await vi.waitFor(() => expect(calls.some(c => JSON.stringify(c.body).includes('offline-sensitive'))).toBe(true))
  await ui.see('Pi · m'); await ui.key('/agent acp codex'); await ui.key('\r'); await ui.see('已切换 ACP · codex')
  expect(ui.frames.join('')).not.toContain('offline-sensitive'); expect(calls.some(c => c.path.endsWith('/prompt'))).toBe(false)
})

it.each([[409,'主 Agent 正在运行'],[400,'参数非法：Missing configured model key']] as const)('keeps navigation available after a switch returns %s', async (code,hint) => {
  const ui = open(); await ui.see('ACP · codex'); status = code
  await ui.key('/agent acp antigravity'); await ui.key('\r'); await ui.see(hint)
  await ui.key('\t'); await ui.see('Task one')
})

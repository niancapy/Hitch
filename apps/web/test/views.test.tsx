// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Client } from '../src/lib/client'
import { App } from '../src/app'
import { Alert } from '../src/components/ui/alert'
import { Badge } from '../src/components/ui/badge'
import { Button } from '../src/components/ui/button'
import { Diff } from '../src/components/diff'
import { Chat } from '../src/views/chat'
import { Tasks } from '../src/views/tasks'
import { Approvals } from '../src/views/approvals'
import { Events } from '../src/views/events'

const client = new Client('http://hitch.test')
declare const jsdom: { window: Window }
beforeEach(() => vi.stubGlobal('localStorage', jsdom.window.localStorage))
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})
function mockDaemon(route: (url: URL, body: unknown) => Response) {
  const fn = vi.fn((url: URL, init: RequestInit) =>
    route(url, init.body ? JSON.parse(String(init.body)) : undefined),
  )
  vi.stubGlobal('fetch', fn)
  return fn
}
it('keeps chat mounted when scrollIntoView returns a promise', async () => {
  const scroll = vi.fn(async () => ({ interrupted: false }))
  const original = HTMLElement.prototype.scrollIntoView
  HTMLElement.prototype.scrollIntoView = scroll
  try {
    mockDaemon(() => Response.json({ text: '收到' }))
    render(<Chat client={client} />)
    const input = screen.getByLabelText('消息')
    fireEvent.change(input, { target: { value: '你好' } })
    fireEvent.click(screen.getByLabelText('发送'))
    expect(screen.getByText('Hitch 思考中…')).toBeTruthy()
    await screen.findByText('收到')
    expect(screen.getByLabelText('消息')).toBe(input)
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' })
  } finally {
    if (original) HTMLElement.prototype.scrollIntoView = original
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
  }
})
it('keeps the IME draft across conflict and sends it on retry', async () => {
  let attempts = 0
  const request = mockDaemon((url, body) => {
    expect(url.pathname).toBe('/api/main-agent/prompt')
    expect(body).toEqual({ text: '你好' })
    return ++attempts === 1
      ? Response.json({ error: 'busy' }, { status: 409 })
      : Response.json({ text: '收到' })
  })
  render(<Chat client={client} />)
  const input = screen.getByLabelText('消息')
  fireEvent.change(input, { target: { value: '你好' } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  expect(request).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  await screen.findByText(/主 Agent 正在处理/)
  expect((input as HTMLTextAreaElement).value).toBe('你好')
  fireEvent.click(screen.getByText('重试'))
  await screen.findByText('收到')
})
it.each(['Playbook', 'Role'])('filters locally and dispatches a %s task', async (kind) => {
  const task = {
    id: 't',
    title: '发布版本',
    status: 'queued',
    current_stage: 'plan',
    created_at: 1,
    updated_at: 1,
  }
  let posts = 0
  mockDaemon((url, body) => {
    expect(url.search).toBe('')
    if (url.pathname === '/api/playbooks') return Response.json([{ id: 'dev', name: '功能交付' }])
    if (url.pathname === '/api/tasks')
      return Response.json([task, { ...task, id: 'b', status: 'running', title: '另一个任务' }])
    if (url.pathname === '/api/tasks/t') return Response.json({ task, runs: [], artifacts: [], timeline: [
      { seq: 1, created_at: 2, event_type: 'stage_transition', payload_json: '{"from":"plan","to":"implement"}' },
    ] })
    expect(url.pathname).toBe('/api/' + (kind === 'Role' ? 'roles' : 'playbooks') + '/dev/run')
    expect(body).toEqual({ title: '发布', goal_md: '测试', created_by: 'web', ...(kind === 'Role' && { cwd: '/work' }) })
    posts++
    return Response.json({ taskId: 't' }, { status: 202 })
  })
  const changed = vi.fn()
  render(<Tasks client={client} roles={[{ id: 'dev', name: '开发者' }]} logs={() => {}} changed={changed} />)
  await screen.findByText('发布版本')
  fireEvent.click(screen.getByRole('button', { name: /排队中 1/ }))
  expect(screen.queryByText('另一个任务')).toBeNull()
  fireEvent.change(screen.getByLabelText('检索任务'), { target: { value: 'absent' } })
  expect(screen.queryByText('发布版本')).toBeNull()
  fireEvent.click(screen.getByText('发起任务'))
  await screen.findByText('功能交付')
  if (kind === 'Role') {
    fireEvent.mouseDown(screen.getByRole('tab', { name: 'Role' }), { button: 0 })
    expect(screen.getByText('开发者')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('项目目录'), { target: { value: ' /work ' } })
  }
  for (const [name, value] of [
    [kind + ' ID', 'dev'],
    ['任务标题', '发布'],
    ['目标描述', '测试'],
  ] as const)
    fireEvent.change(screen.getByLabelText(name), { target: { value } })
  fireEvent.click(screen.getByText('创建任务'))
  await screen.findByText('查看实时日志')
  fireEvent.mouseDown(screen.getByRole('tab', { name: '时间线' }), { button: 0 })
  await screen.findByText('plan → implement')
  expect(posts).toBe(1)
  expect(changed).toHaveBeenCalledOnce()
})
it('refreshes the filtered task list and selected detail and opens its pending approval', async () => {
  let task = { id: 't', title: '部署预览', status: 'running', current_stage: 'plan', created_at: 1, updated_at: 1 }
  mockDaemon(url => {
    if (url.pathname === '/api/tasks') return Response.json([task, { ...task, id: 'other', title: '其他任务' }])
    expect(url.pathname).toBe('/api/tasks/t')
    return Response.json({ task, runs: [], artifacts: [] })
  })
  const props = { client, logs: vi.fn(), openApprovals: vi.fn() }
  const view = render(<Tasks {...props} revision={0} />)
  fireEvent.click(await screen.findByRole('button', { name: '执行中 2' }))
  fireEvent.change(screen.getByLabelText('检索任务'), { target: { value: '部署' } })
  fireEvent.click(screen.getByText('部署预览'))
  await screen.findByRole('heading', { name: '部署预览' })
  expect(screen.queryByText('去审批')).toBeNull()
  fireEvent.mouseDown(screen.getByRole('tab', { name: '时间线' }), { button: 0 })

  task = { ...task, title: '部署服务', current_stage: 'review' }
  view.rerender(<Tasks {...props} revision={1} />)
  await screen.findByRole('heading', { name: '部署服务' })
  expect(screen.getByRole('button', { name: /部署服务/, pressed: true })).toBeTruthy()
  expect(screen.getByRole('button', { name: '执行中 2', pressed: true })).toBeTruthy()
  expect(screen.queryByText('其他任务')).toBeNull()
  expect(screen.getByText('创建任务')).toBeTruthy()

  task = { ...task, status: 'awaiting_approval' }
  view.rerender(<Tasks {...props} revision={2} />)
  fireEvent.click(await screen.findByRole('button', { name: '去审批' }))
  expect(props.openApprovals).toHaveBeenCalledWith('t')
  expect(screen.getByRole('button', { name: '执行中 0', pressed: true })).toBeTruthy()
  expect(screen.getByDisplayValue('部署')).toBeTruthy()
})
it('targets the selected task when opening an approval from the inbox', async () => {
  mockDaemon(url => url.pathname === '/api/approvals' ? Response.json(['other', 'target'].map(id => ({
    id, task_id: id, source: 'playbook_gate', created_at: 10, payload_json: '{}', action_summary: id + ' gate',
  }))) : Response.json({ task: { title: 'Selected' }, artifacts: [], runs: [] }))
  render(<Approvals client={client} initialTask="target" changed={() => {}} />)
  await waitFor(() => expect(screen.getByRole('button', { name: /target gate/ }).getAttribute('aria-pressed')).toBe('true'))
})
it('opens an approval from its context menu', async () => {
  mockDaemon(url => url.pathname === '/api/approvals' ? Response.json([{
    id: 'a', task_id: null, source: 'main_agent_tool', created_at: 10, payload_json: '{}', action_summary: '检查变更',
  }]) : Response.json({ artifacts: [], runs: [] }))
  render(<Approvals client={client} changed={() => {}} />)
  const entry = await screen.findByRole('button', { name: /检查变更/ })
  fireEvent.contextMenu(entry, { clientX: 20, clientY: 20 })
  fireEvent.click(screen.getByRole('menuitem', { name: '打开审批详情' }))
  await screen.findByRole('heading', { name: '检查变更' })
})
it.each(['default', 'linked', 'mobile'])('keeps the %s approval and draft until resolved elsewhere', async mode => {
  if (mode === 'mobile') vi.stubGlobal('innerWidth', 390)
  const first = { id: 'a', task_id: 't', source: 'playbook_gate', created_at: 1, payload_json: '{}', action_summary: '发布' }
  const other = { ...first, id: 'b', action_summary: '其他审批' }
  let rows = mode === 'mobile' ? [other, first] : [first, other]
  let title = '初始变更'
  mockDaemon(url => {
    if (url.pathname === '/api/approvals') return Response.json(rows)
    expect(url.pathname).toBe('/api/tasks/t')
    return Response.json({ artifacts: [{ id: 'diff', kind: 'diff_summary', title, content_md: '+line' }] })
  })
  const props = { client, changed: vi.fn(), initialTask: mode === 'linked' ? 't' : '' }
  const view = render(<Approvals {...props} revision={0} />)
  if (mode === 'mobile') {
    fireEvent.click(await screen.findByRole('button', { name: /发布/ }))
    await screen.findByRole('heading', { name: '发布' })
  }
  await screen.findByText('初始变更')
  fireEvent.click(screen.getByText('驳回'))
  const note = screen.getByLabelText('修改意见')
  fireEvent.change(note, { target: { value: '补充测试' } })

  rows = [other, { ...first, action_summary: '发布服务' }]
  title = '最新变更'
  view.rerender(<Approvals {...props} revision={1} />)
  await screen.findByRole('heading', { name: '发布服务' })
  await screen.findByText('最新变更')
  expect(screen.getByDisplayValue('补充测试')).toBe(note)

  rows = [other]
  view.rerender(<Approvals {...props} revision={2} />)
  await screen.findByText(/已由其他人处理/)
  expect(screen.queryByText('批准')).toBeNull()
  expect(screen.queryByText('驳回')).toBeNull()
  expect(screen.queryByLabelText('修改意见')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /其他审批/, pressed: false }))
  await screen.findByRole('heading', { name: '其他审批' })
  expect(screen.queryByLabelText('修改意见')).toBeNull()
  expect(props.changed).not.toHaveBeenCalled()
})
it.each(['approve', 'reject', 'conflict', 'missing'])(
  'refreshes the nullable-task approval after %s',
  async (mode) => {
    let decided = false
    mockDaemon((url, body) => {
      if (url.pathname === '/api/approvals')
        return Response.json(
          decided
            ? []
            : [
                {
                  id: 'a',
                  task_id: null,
                  source: 'main_agent_tool',
                  created_at: 10,
                  payload_json: '{}',
                  action_summary: '调用工具',
                },
              ],
        )
      expect(url.pathname).toBe('/api/approvals/a/decide')
      expect(body).toEqual(
        mode === 'reject'
          ? { status: 'rejected', decided_via: 'web', decision_note: '补充说明' }
          : { status: 'approved', decided_via: 'web' },
      )
      decided = true
      return Response.json({}, { status: mode === 'missing' ? 404 : mode === 'conflict' ? 409 : 200 })
    })
    const changed = vi.fn()
    render(<Approvals client={client} changed={changed} />)
    await screen.findByText('无关联任务')
    if (mode === 'reject') {
      fireEvent.click(screen.getByText('驳回'))
      fireEvent.change(screen.getByLabelText('修改意见'), { target: { value: '补充说明' } })
      fireEvent.click(screen.getByText('确认驳回'))
    } else fireEvent.click(screen.getByText('批准'))
    await screen.findByText('当前没有待审批事项')
    expect(changed).toHaveBeenCalledOnce()
    if (mode === 'conflict' || mode === 'missing')
      expect(screen.getByRole('status').textContent).toContain('已由其他人处理')
  },
)
it('renders a live frame and resumes from the last rendered sequence', async () => {
  const event = {
    seq: 4,
    event_type: 'stage_completed',
    task_id: 't',
    payload_json: '{"stage":"plan"}',
    created_at: 10,
  }
  const cursors: string[] = []
  mockDaemon((url) => {
    expect(url.searchParams.get('taskId')).toBe('t')
    if (url.pathname === '/api/events') {
      cursors.push(url.searchParams.get('afterSeq')!)
      return Response.json([])
    }
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('id: 4\ndata: ' + JSON.stringify(event) + '\n\n'))
      },
    })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  })
  render(<Events client={client} initial="t" />)
  fireEvent.click(await screen.findByText('stage_completed'))
  await screen.findByText('复制 JSON')
  fireEvent.click(screen.getByText('暂停'))
  await screen.findByText('已暂停')
  fireEvent.click(screen.getByText('恢复'))
  await waitFor(() => expect(cursors).toEqual(['0', '4']))
})

it('retains the draft on 503 and shows distinct user and agent turns on retry', async () => {
  let configured = false
  mockDaemon(() =>
    configured ? Response.json({ text: '已处理' }) : Response.json({ error: 'unavailable' }, { status: 503 }),
  )
  render(<Chat client={client} />)
  const draft = screen.getByLabelText('消息') as HTMLTextAreaElement
  fireEvent.change(draft, { target: { value: '请检查任务' } })
  fireEvent.click(screen.getByLabelText('发送'))
  await screen.findByText(/请检查模型配置/)
  expect(draft.value).toBe('请检查任务')
  configured = true
  fireEvent.click(screen.getByText('重试'))
  await screen.findByText('已处理')
  expect(screen.getByText('请检查任务').closest('article')?.classList.contains('bg-muted/60')).toBe(true)
  expect(screen.getByText('已处理').closest('article')?.classList.contains('bg-muted/60')).toBe(false)
})
const health = {
  scheduler: { active: 0, maxConcurrent: 1, queued: 0 },
  nodes: [],
  uptimeMs: 1000,
  pendingApprovals: 0,
}
it('cancels a mobile rejection and submits without a note via keyboard', async () => {
  vi.stubGlobal('innerWidth', 390)
  let decision: unknown
  mockDaemon((u, body) => {
    if (u.pathname === '/api/approvals')
      return Response.json(
        decision
          ? []
          : [
              {
                id: 'a',
                source: 'main_agent_tool',
                task_id: null,
                action_summary: '检查任务',
                payload_json: '{}',
                created_at: 0,
              },
            ],
      )
    decision = body
    return Response.json({})
  })
  render(<Approvals client={client} changed={() => {}} />)
  fireEvent.click(await screen.findByRole('button', { name: /检查任务/ }))
  await screen.findByRole('dialog', { name: '审批详情' })
  fireEvent.click(screen.getByText('驳回'))
  fireEvent.change(screen.getByLabelText('修改意见'), { target: { value: '草稿' } })
  fireEvent.click(screen.getByText('取消'))
  expect(decision).toBeUndefined()
  fireEvent.click(screen.getByText('驳回'))
  fireEvent.keyDown(screen.getByLabelText('修改意见'), { key: 'Enter', ctrlKey: true })
  await screen.findByText('当前没有待审批事项')
  expect(decision).toEqual({ status: 'rejected', decided_via: 'web' })
  expect(screen.queryByRole('dialog')).toBeNull()
})
it('copies the original diff with protected line numbers and counts', async () => {
  const raw = '@@ -1 +1 @@\n-old\n+new\n'
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  render(<Diff content={raw} />)
  expect(screen.getByText('+1')).toBeTruthy()
  expect(screen.getByText('−1')).toBeTruthy()
  expect(
    screen
      .getAllByText('1')
      .every((el) => el.classList.contains('select-none') && el.classList.contains('shrink-0')),
  ).toBe(true)
  fireEvent.click(screen.getByText('复制 Diff'))
  await screen.findByText('已复制')
  expect(writeText).toHaveBeenCalledWith(raw)
})
it('merges utility overrides and distinguishes all alert variants', () => {
  render(
    <>
      <Button variant="outline" className="h-12">
        操作
      </Button>
      {(['default', 'warning', 'destructive'] as const).map((v) => (
        <Alert key={v} variant={v} className="px-8">
          {v}
        </Alert>
      ))}
    </>,
  )
  const classes = screen.getByText('操作').classList
  expect(classes.contains('h-12')).toBe(true)
  expect(classes.contains('h-9')).toBe(false)
  expect(classes.contains('outline')).toBe(false)
  const alerts = screen.getAllByRole('alert')
  expect(new Set(alerts.map((el) => el.className)).size).toBe(3)
  expect(alerts.every((el) => el.classList.contains('px-8'))).toBe(true)
})

it('groups board and runtime badges by semantic state', () => {
  const groups = {
    running: ['running', 'in_progress'],
    review: ['reviewing', 'in_review'],
    warning: ['changes_requested', 'blocked', 'queued'],
    done: ['done', 'completed'],
    destructive: ['failed'],
    foreground: ['todo'],
    'muted-foreground': ['backlog', 'cancelled'],
  }
  const tones = Object.values(groups).flat()
  render(<>{tones.map(tone => <Badge key={tone} tone={tone}>{tone}</Badge>)}</>)
  for (const [color, states] of Object.entries(groups)) {
    for (const state of states) expect(screen.getByText(state).classList.contains('text-' + color)).toBe(true)
  }
})

it.each([false, true])('syncs the initial and switched theme only with local WebView2 (remote=%s)', remote => {
  const themeColor = document.createElement('meta')
  themeColor.name = 'theme-color'
  document.head.append(themeColor)
  onTestFinished(() => themeColor.remove())
  const postMessage = vi.fn()
  vi.stubGlobal('chrome', { webview: { postMessage } })
  vi.stubGlobal('__HITCH_REMOTE__', remote)
  mockDaemon(() => Response.json([]))
  render(<App />)
  expect(screen.getByRole('img', { name: 'Hitch' }).querySelector('use')?.getAttribute('href')).toBe('/icon.svg#mark')
  expect(themeColor.content).toBe('#FAF8F3')
  fireEvent.click(screen.getByLabelText('切换主题'))
  expect(localStorage.getItem('hitch.theme')).toBe('dark')
  expect(document.documentElement.classList.contains('dark')).toBe(true)
  expect(themeColor.content).toBe('#27292C')
  fireEvent.click(screen.getByLabelText('切换主题'))
  expect(themeColor.content).toBe('#FAF8F3')
  expect(postMessage.mock.calls).toEqual(remote ? [] : [
    [{ type: 'hitch:theme', theme: 'light' }],
    [{ type: 'hitch:theme', theme: 'dark' }],
    [{ type: 'hitch:theme', theme: 'light' }],
  ])
})

it('isolates chat history, drafts and pending replies across same-origin daemon prefixes', async () => {
  localStorage.setItem('hitch.connection', JSON.stringify({ url: '/dev/' }))
  let release!: (response: Response) => void
  const delayed = new Promise<Response>((resolve) => {
    release = resolve
  })
  let sent = 0
  const fetch = vi.fn((url: URL) => {
    if (url.pathname.endsWith('/runtime')) return Response.json({ error: 'unknown route' }, { status: 404 })
    if (url.pathname === '/dev/api/main-agent/prompt')
      return ++sent === 1 ? Response.json({ text: '开发历史' }) : delayed
    return Response.json(url.pathname.endsWith('/health') ? health : [])
  })
  vi.stubGlobal('fetch', fetch)
  render(<App />)
  const draft = await screen.findByLabelText('消息')
  fireEvent.change(draft, { target: { value: '第一条' } })
  fireEvent.click(screen.getByLabelText('发送'))
  await screen.findByText('开发历史')
  fireEvent.change(draft, { target: { value: '开发草稿' } })
  fireEvent.click(screen.getByLabelText('发送'))
  expect(sent).toBe(2)
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  fireEvent.click(within(screen.getByRole('region', {name: location.host})).getByText('编辑'))
  fireEvent.change(screen.getByLabelText('Daemon Base URL'), { target: { value: '/prod/' } })
  fireEvent.click(screen.getByText('保存运行时'))
  await waitFor(() => expect(JSON.parse(localStorage.getItem('hitch.runtimes')!).profiles[1].url).toBe('/prod/'))
  fireEvent.click(screen.getByRole('button', { name: '对话' }))
  expect((await screen.findByLabelText('消息') as HTMLTextAreaElement).value).toBe('')
  expect(screen.queryByText('开发历史')).toBeNull()
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '生产草稿' } })
  await act(async () => release(Response.json({ text: '延迟的开发回复' })))
  expect(screen.queryByText('延迟的开发回复')).toBeNull()
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('生产草稿')
})

it('waits for the runtime before accepting input and keeps the board synced through the workspace stream', async () => {
  let resolve!: (value: Response) => void
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const startup = new Promise<Response>(done => { resolve = done })
  const task = { id: 't', title: '跨端协作', status: 'running', current_stage: 'plan', created_at: 1, updated_at: 1 }
  vi.stubGlobal('fetch', async (url: URL) => {
    if (url.pathname.endsWith('/runtime')) return startup
    if (url.pathname.endsWith('/stream')) return new Response(new ReadableStream({ start(c) { stream = c } }),
      { headers: { 'Content-Type': 'text/event-stream' } })
    if (url.pathname === '/api/tasks') return Response.json([task])
    if (url.pathname === '/api/tasks/t') return Response.json({ task, runs: [], artifacts: [] })
    return Response.json([])
  })
  render(<App />)
  expect(screen.queryByLabelText('消息')).toBeNull()
  resolve(Response.json({ available: false, running: false, runtime: null, roles: [], presets: [], providerApis: [] }))
  await screen.findByLabelText('消息')
  fireEvent.click(screen.getByLabelText('收起侧栏'))
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  expect(document.activeElement).toBe(screen.getByLabelText('搜索会话'))
  fireEvent.click(screen.getByRole('button', { name: '任务看板' }))
  fireEvent.click(await screen.findByText('跨端协作'))
  await screen.findByText('查看实时日志')
  task.status = 'awaiting_approval'
  stream.enqueue(new TextEncoder().encode('event: stage_transition\ndata: {}\n\n'))
  fireEvent.click(await screen.findByText('去审批'))
  await screen.findByText('该任务当前没有待审批事项。')
  stream.close()
})

it('focuses session search after the mobile drawer opens', async () => {
  vi.stubGlobal('innerWidth', 360)
  mockDaemon(url => {
    if (url.pathname.endsWith('/sessions')) return Response.json([
      { id: 'one', title: '移动端会话', attention_state: 'idle', cwd: '/one', role_id: 'main' },
    ])
    if (url.pathname.endsWith('/runtime')) return Response.json({
      available: false, running: false, runtime: null, roles: [], presets: [], providerApis: [],
    })
    if (url.pathname.endsWith('/stream')) return new Response(new ReadableStream(), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
    return Response.json([])
  })
  render(<App />)
  await screen.findByLabelText('消息')
  fireEvent.keyDown(window, { key: 'k', ctrlKey: true })
  const drawer = await screen.findByRole('dialog', { name: '工作空间' })
  await waitFor(() => expect(document.activeElement).toBe(within(drawer).getByLabelText('搜索会话')))
  fireEvent.keyDown(window, { key: '2', ctrlKey: true })
  expect(within(drawer).getByLabelText('对话').getAttribute('aria-current')).toBe('page')
  fireEvent.contextMenu(await within(drawer).findByText('移动端会话'))
  fireEvent.pointerDown(screen.getByRole('menuitem', { name: '打开会话' }))
  expect(screen.getByRole('dialog')).toBe(drawer)
  fireEvent.keyDown(window, { key: 'Escape' })
  fireEvent.click(within(drawer).getByLabelText('关闭'))
  fireEvent.click(screen.getByLabelText('打开工作区导航'))
  fireEvent.click(within(screen.getByRole('dialog')).getByLabelText('任务看板'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('heading', { name: '任务看板' })).toBeTruthy()
})

it('provides a desktop compact rail and an app context menu', async () => {
  mockDaemon(url => {
    if (url.pathname.endsWith('/runtime')) return Response.json({
      available: false, running: false, runtime: null, roles: [], presets: [], providerApis: [],
    })
    if (url.pathname.endsWith('/stream')) return new Response(new ReadableStream(), {
      headers: { 'Content-Type': 'text/event-stream' },
    })
    return Response.json([])
  })
  render(<App />)
  await screen.findByLabelText('消息')

  fireEvent.click(screen.getByLabelText('收起侧栏'))
  expect(screen.getByLabelText('展开侧栏')).toBeTruthy()
  expect(screen.getByLabelText('对话').getAttribute('aria-current')).toBe('page')
  vi.stubGlobal('innerWidth', 1023)
  fireEvent.resize(window)
  fireEvent.click(screen.getByLabelText('打开工作区导航'))
  await screen.findByRole('dialog', { name: '工作空间' })
  vi.stubGlobal('innerWidth', 1024)
  fireEvent.resize(window)
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(screen.getByLabelText('展开侧栏'))
  expect(screen.getByLabelText('收起侧栏')).toBeTruthy()

  fireEvent.contextMenu(document.querySelector('.shell')!, { clientX: 120, clientY: 120 })
  expect(screen.getByRole('menu')).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: '刷新工作区' }))
  expect(screen.queryByRole('menu')).toBeNull()
})

it('navigates by number without resetting the current session or reconnecting Studio', async () => {
  const session = { id: 'one', title: '继续工作', attention_state: 'idle', cwd: '/one', role_id: 'main' }
  const streams: AbortSignal[] = []
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/runtime')) return Response.json({
      available: false, running: false, runtime: null, roles: [], presets: [], providerApis: [],
    })
    if (url.pathname.endsWith('/stream')) {
      streams.push(init.signal!)
      return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    if (url.pathname.endsWith('/sessions')) return Response.json([session])
    if (url.pathname.endsWith('/one')) return Response.json({ session, messages: [], queuedPrompts: [] })
    if (url.pathname.endsWith('/health')) return Response.json(health)
    return Response.json([])
  })
  render(<App />)
  fireEvent.click(await screen.findByText(session.title))
  await screen.findByRole('heading', { name: session.title })
  fireEvent.keyDown(window, { key: '2', ctrlKey: true, isComposing: true })
  expect(screen.getByLabelText('对话').getAttribute('aria-current')).toBe('page')
  for (const [index, title] of ['任务看板', '审批队列', '实时事件', '设置'].entries()) {
    fireEvent.keyDown(window, { key: String(index + 2), ctrlKey: true })
    expect(screen.getByLabelText(title).getAttribute('aria-current')).toBe('page')
  }
  fireEvent.keyDown(window, { key: '1', metaKey: true })
  expect(screen.getByRole('heading', { name: session.title })).toBeTruthy()
  expect(streams.filter(signal => !signal.aborted)).toEqual([streams[0]])
  fireEvent.keyDown(window, { key: 'O', ctrlKey: true, shiftKey: true })
  expect(screen.getByRole('heading', { name: '新对话' })).toBeTruthy()
})

it('switches from the chat header and keeps Pi inputs on a conflict', async () => {
  let piAttempts = 0
  let runtime: unknown = {driver:'acp',cliPreset:'codex'}
  const sent: unknown[] = []
  mockDaemon((url,body) => {
    if (!url.pathname.endsWith('/runtime')) return Response.json(url.pathname.endsWith('/tasks') ? [] : {})
    if (body) {
      sent.push(body)
      if ((body as {driver:string}).driver === 'pi') {
        piAttempts++
        if (piAttempts <= 2) return Response.json({error: piAttempts === 1 ? 'busy' : 'invalid model'}, {status: piAttempts === 1 ? 409 : 400})
        runtime = {driver:'pi',provider:{model:'offline',provider:'custom',api:'openai-completions',baseUrl:'https://model.test',hasApiKey:true}}
      } else runtime = body
    }
    return Response.json({available:true,running:false,runtime,presets:['antigravity','codex'],detectedPresets:['antigravity','codex'].map(preset => ({preset,command:preset,args:[],available:true,mode:'acp',resolvedPath:'/bin/'+preset,source:'default'})),providerApis:['openai-completions']})
  })
  render(<App />); await screen.findByText('ACP · codex'); const trigger = screen.getByLabelText('切换主 Agent 引擎')
  fireEvent.click(trigger); fireEvent.click(within(screen.getByRole('region',{name:'antigravity'})).getByText('连接')); await screen.findByText('ACP · antigravity')
  fireEvent.click(trigger); fireEvent.mouseDown(screen.getByRole('tab',{name:'Pi 代理商核心'}),{button:0})
  fireEvent.change(screen.getByLabelText('模型 ID'),{target:{value:'offline'}})
  fireEvent.change(screen.getByLabelText('接口地址 (Base URL)'),{target:{value:'https://model.test'}})
  const key = screen.getByLabelText('API Key（可选）') as HTMLInputElement; expect(key.type).toBe('password')
  fireEvent.click(screen.getByText('切换至 Pi')); await screen.findByText(/无法切换/)
  expect(sent.at(-1)).toEqual({driver:'pi',provider:{model:'offline',provider:'custom',baseUrl:'https://model.test',api:'openai-completions'}})
  fireEvent.change(key,{target:{value:'offline-sensitive'}})
  fireEvent.click(screen.getByText('切换至 Pi')); await screen.findByText(/参数非法.*invalid model/)
  expect(key.value).toBe('offline-sensitive')
  fireEvent.click(screen.getByText('切换至 Pi')); await screen.findByText('Pi · offline')
  fireEvent.click(trigger); await screen.findByText(/Key: 已配置/)
  fireEvent.mouseDown(screen.getByRole('tab',{name:'Pi 代理商核心'}),{button:0})
  expect((screen.getByLabelText('API Key（可选）') as HTMLInputElement).value).toBe('')
  expect(JSON.stringify(localStorage)).not.toContain('offline-sensitive')
})

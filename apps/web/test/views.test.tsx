// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Client } from '../src/lib/client'
import { App } from '../src/app'
import { Alert } from '../src/components/ui/alert'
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
    if (url.pathname === '/api/tasks')
      return Response.json([task, { ...task, id: 'b', status: 'running', title: '另一个任务' }])
    if (url.pathname === '/api/tasks/t') return Response.json({ task, runs: [], artifacts: [] })
    expect(url.pathname).toBe('/api/' + (kind === 'Role' ? 'roles' : 'playbooks') + '/dev/run')
    expect(body).toEqual({ title: '发布', goal_md: '测试', created_by: 'web' })
    posts++
    return Response.json({ taskId: 't' }, { status: 202 })
  })
  render(<Tasks client={client} logs={() => {}} />)
  await screen.findByText('发布版本')
  fireEvent.click(screen.getByRole('button', { name: /排队中 1/ }))
  expect(screen.queryByText('另一个任务')).toBeNull()
  fireEvent.change(screen.getByLabelText('检索任务'), { target: { value: 'absent' } })
  expect(screen.queryByText('发布版本')).toBeNull()
  fireEvent.click(screen.getByText('发起任务'))
  if (kind === 'Role') fireEvent.mouseDown(screen.getByRole('tab', { name: 'Role' }), { button: 0 })
  for (const [name, value] of [
    [kind + ' ID', 'dev'],
    ['任务标题', '发布'],
    ['目标描述', '测试'],
  ] as const)
    fireEvent.change(screen.getByLabelText(name), { target: { value } })
  fireEvent.click(screen.getByText('创建任务'))
  await screen.findByText('查看实时日志')
  expect(posts).toBe(1)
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
function settings() {
  render(<App />)
  fireEvent.click(screen.getByText('节点与配置'))
  return screen.getByLabelText('Bearer Token（可选）') as HTMLInputElement
}
it('immediately clears the active and persisted credential across 401 and reload', async () => {
  localStorage.setItem('hitch.connection', JSON.stringify({ url: 'https://daemon.test', token: 'fixture-A' }))
  const fetch = vi.fn((url: URL, init: RequestInit) => {
    if (url.pathname === '/health') return Response.json(health)
    return new Headers(init.headers).has('Authorization')
      ? Response.json([])
      : Response.json({ error: 'required' }, { status: 401 })
  })
  vi.stubGlobal('fetch', fetch)
  const token = settings()
  expect(token.value).toBe('fixture-A')
  fetch.mockClear()
  fireEvent.click(screen.getByText('清除'))
  expect(token.value).toBe('')
  await waitFor(() => expect(fetch.mock.calls.some(([u]) => u.pathname === '/api/tasks')).toBe(true))
  fireEvent.click(screen.getByText('保存并检测'))
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('401'))
  cleanup()
  expect(settings().value).toBe('')
  expect(fetch.mock.calls.every(([, init]) => !new Headers(init.headers).has('Authorization'))).toBe(true)
})
it('isolates origin credentials and preserves the configured gateway prefix', async () => {
  localStorage.setItem('hitch.connection', JSON.stringify({ url: 'https://a.test', token: 'fixture-A' }))
  const fetch = vi.fn((url: URL, init: RequestInit) => {
    if (url.pathname.endsWith('/health')) return Response.json(health)
    if (url.origin === 'https://b.test' && !new Headers(init.headers).has('Authorization'))
      return Response.json({ error: 'required' }, { status: 401 })
    return Response.json([])
  })
  vi.stubGlobal('fetch', fetch)
  const token = settings()
  fireEvent.change(screen.getByLabelText('Daemon Base URL'), { target: { value: 'https://b.test/gateway/' } })
  expect(token.value).toBe('')
  fireEvent.click(screen.getByText('保存并检测'))
  await waitFor(() => expect(screen.getByRole('status').textContent).toContain('401'))
  const calls = fetch.mock.calls.filter(([url]) => url.origin === 'https://b.test')
  expect(calls.map(([u]) => u.pathname)).toEqual(['/gateway/health', '/gateway/api/tasks'])
  expect(calls.every(([, init]) => !new Headers(init.headers).has('Authorization'))).toBe(true)
  fireEvent.change(token, { target: { value: 'fixture-B' } })
  fireEvent.click(screen.getByText('保存并检测'))
  await waitFor(() => expect(localStorage.getItem('hitch.token.https://b.test')).toBe('fixture-B'))
  expect(localStorage.getItem('hitch.token.https://a.test')).toBe('fixture-A')
})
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

it('ignores a delayed health probe after leaving settings and clearing the token', async () => {
  const origin = 'https://daemon.test'
  localStorage.setItem('hitch.connection', JSON.stringify({ url: origin, token: 'fixture-A' }))
  let release!: (response: Response) => void
  const delayed = new Promise<Response>((resolve) => {
    release = resolve
  })
  let hold = false
  const fetch = vi.fn((url: URL, init: RequestInit) => {
    if (url.pathname === '/health') return hold ? delayed : Response.json(health)
    return Response.json([])
  })
  vi.stubGlobal('fetch', fetch)
  settings()
  hold = true
  fireEvent.click(screen.getByText('保存并检测'))
  expect(fetch.mock.lastCall?.[0].pathname).toBe('/health')
  hold = false
  fireEvent.click(screen.getByRole('button', { name: '对话' }))
  fireEvent.click(screen.getByRole('button', { name: '节点与配置' }))
  fireEvent.click(screen.getByText('清除'))
  fetch.mockClear()
  await act(async () => release(Response.json(health)))
  fireEvent.click(screen.getByLabelText('刷新'))
  await waitFor(() => expect(fetch.mock.calls.some(([url]) => url.pathname === '/api/tasks')).toBe(true))
  expect(localStorage.getItem('hitch.token.' + origin)).toBeNull()
  expect(fetch.mock.calls.every(([, init]) => !new Headers(init.headers).has('Authorization'))).toBe(true)
})

it('clears only the origin in the URL field while keeping the active connection', async () => {
  localStorage.setItem('hitch.connection', JSON.stringify({ url: 'https://a.test' }))
  localStorage.setItem('hitch.token.https://a.test', 'fixture-A')
  localStorage.setItem('hitch.token.https://b.test', 'fixture-B')
  const fetch = vi.fn((url: URL, init: RequestInit) =>
    Response.json(url.pathname === '/health' ? health : []),
  )
  vi.stubGlobal('fetch', fetch)
  settings()
  fireEvent.change(screen.getByLabelText('Daemon Base URL'), {
    target: { value: 'https://B.test:443/gateway' },
  })
  fireEvent.click(screen.getByText('清除'))
  expect(localStorage.getItem('hitch.token.https://b.test')).toBeNull()
  expect(localStorage.getItem('hitch.token.https://a.test')).toBe('fixture-A')
  fetch.mockClear()
  fireEvent.click(screen.getByLabelText('刷新'))
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(
        ([url, init]) =>
          url.href === 'https://a.test/api/tasks' &&
          new Headers(init.headers).get('Authorization') === 'Bearer fixture-A',
      ),
    ).toBe(true),
  )
})

it('isolates chat history, drafts and pending replies across same-origin daemon prefixes', async () => {
  localStorage.setItem('hitch.connection', JSON.stringify({ url: '/dev/' }))
  let release!: (response: Response) => void
  const delayed = new Promise<Response>((resolve) => {
    release = resolve
  })
  let sent = 0
  const fetch = vi.fn((url: URL) => {
    if (url.pathname === '/dev/api/main-agent/prompt')
      return ++sent === 1 ? Response.json({ text: '开发历史' }) : delayed
    return Response.json(url.pathname.endsWith('/health') ? health : [])
  })
  vi.stubGlobal('fetch', fetch)
  render(<App />)
  const draft = screen.getByLabelText('消息')
  fireEvent.change(draft, { target: { value: '第一条' } })
  fireEvent.click(screen.getByLabelText('发送'))
  await screen.findByText('开发历史')
  fireEvent.change(draft, { target: { value: '开发草稿' } })
  fireEvent.click(screen.getByLabelText('发送'))
  expect(sent).toBe(2)
  fireEvent.click(screen.getByRole('button', { name: '节点与配置' }))
  fireEvent.change(screen.getByLabelText('Daemon Base URL'), { target: { value: '/prod/' } })
  fireEvent.click(screen.getByText('保存并检测'))
  await waitFor(() => expect(JSON.parse(localStorage.getItem('hitch.connection')!).url).toBe('/prod'))
  fireEvent.click(screen.getByRole('button', { name: '对话' }))
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('')
  expect(screen.queryByText('开发历史')).toBeNull()
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '生产草稿' } })
  await act(async () => release(Response.json({ text: '延迟的开发回复' })))
  expect(screen.queryByText('延迟的开发回复')).toBeNull()
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('生产草稿')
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
    return Response.json({available:true,running:false,runtime,presets:['antigravity','codex'],providerApis:['openai-completions']})
  })
  render(<App />); await screen.findByText('ACP · codex'); const trigger = screen.getByLabelText('切换主 Agent 引擎')
  fireEvent.click(trigger); fireEvent.click(screen.getByRole('button',{name:'antigravity'})); await screen.findByText('ACP · antigravity')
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

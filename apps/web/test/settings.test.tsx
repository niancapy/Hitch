// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { App } from '../src/app'
import { Approvals } from '../src/views/approvals'
import { Events } from '../src/views/events'
import { Client } from '../src/lib/client'
import { useResource } from '../src/lib/resource'
import { loadRuntimes, local, runtimePath } from '../src/lib/runtimes'
import { ACP_PRESET_PRIORITY, type MainAgentRuntimeResponse } from '@hitch/shared'

declare const jsdom: { window: Window }
beforeEach(() => vi.stubGlobal('localStorage', jsdom.window.localStorage))
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  localStorage.clear()
  vi.unstubAllGlobals()
})
const runtime: MainAgentRuntimeResponse = {
  available: true,
  running: false,
  runtime: { driver: 'acp', cliPreset: 'codex', executionMode: 'cli_fallback' },
  presets: [...ACP_PRESET_PRIORITY],
  providerApis: ['openai-completions'],
  autoConfigured: true,
  hostInfo: { hostname: 'build-host', platform: 'linux', arch: 'x64', port: 7421, mode: 'dev' },
  detectedPresets: ACP_PRESET_PRIORITY.map((preset) => {
    const available = preset === 'codex' || preset === 'antigravity'
    return {
      preset,
      available,
      command: preset,
      args: [],
      mode: preset === 'codex' ? 'cli_fallback' : available ? 'acp' : 'unavailable',
      source: preset === 'codex' ? 'env_override' : 'default',
      resolvedPath: available ? '/bin/' + preset : null,
      ...(!available && { reason: '命令不在 PATH' }),
    }
  }),
}
const health = {
  mode: 'dev',
  port: 7421,
  pid: 100,
  uptimeMs: 60000,
  pendingApprovals: 0,
  scheduler: { active: 0, maxConcurrent: 1, queued: 0 },
}
function reply(url: URL, state = runtime) {
  if (url.pathname.endsWith('/health')) return Response.json(health)
  if (url.pathname.endsWith(runtimePath)) return Response.json(state)
  return Response.json([])
}
function openSettings() {
  render(<App />)
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
}
const card = (name: string) => within(screen.getByRole('region', { name }))
const change = (name: string, value: string) =>
  fireEvent.change(screen.getByLabelText(name), { target: { value } })
const button = (name: string) => screen.getByRole('button', { name })
const tab = (name: string) => fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 })

it('starts with a protected same-origin profile and migrates legacy credentials once', () => {
  expect(loadRuntimes()).toEqual({ profiles: [local], active: 'local' })
  localStorage.setItem('hitch.connection', JSON.stringify({ url: 'https://old.test/gw', token: 'fixture-A' }))
  const migrated = loadRuntimes()
  expect(migrated.profiles.find((p) => p.id === migrated.active)?.url).toBe('https://old.test/gw')
  expect(loadRuntimes()).toEqual(migrated)
  expect(localStorage.getItem('hitch.connection')).toBeNull()
  expect(localStorage.getItem('hitch.runtimes')).not.toContain('fixture-A')
  expect(localStorage.getItem('hitch.token.https://old.test')).toBe('fixture-A')
})
it('keeps the SSH target fixed while allowing its bearer token to be set', async () => {
  vi.stubGlobal('__HITCH_REMOTE__', true)
  vi.stubGlobal('fetch', (url: URL) => reply(url))
  localStorage.setItem('hitch.runtimes', JSON.stringify({ profiles: [{ ...local, name: 'SSH 工作台' }], active: local.id }))
  openSettings()
  expect(screen.queryByRole('button', { name: '添加运行时' })).toBeNull()
  fireEvent.click(card('SSH 工作台').getByText('编辑'))
  expect((screen.getByLabelText('Daemon Base URL') as HTMLInputElement).disabled).toBe(true)
  change('Bearer Token（可选）', 'ssh-fixture')
  fireEvent.click(button('保存运行时'))
  await waitFor(() => expect(localStorage.getItem('hitch.token.' + location.origin)).toBe('ssh-fixture'))
})

it('manages profiles, scopes tokens by origin, and switches authenticated requests', async () => {
  const fetch = vi.fn((url: URL, init: RequestInit) => {
    if (
      url.hostname === 'b.test' &&
      !new Headers(init.headers).has('Authorization') &&
      !url.pathname.endsWith('/health')
    )
      return Response.json({ error: 'required' }, { status: 401 })
    return reply(url)
  })
  vi.stubGlobal('fetch', fetch)
  openSettings()
  expect(card(local.name).queryByText('删除')).toBeNull()
  fireEvent.click(card(local.name).getByText('编辑'))
  expect((screen.getByLabelText('Daemon Base URL') as HTMLInputElement).disabled).toBe(true)
  change('运行时名称', '开发机')
  change('Bearer Token（可选）', 'fixture-local')
  fireEvent.click(button('保存运行时'))
  fireEvent.click(button('添加运行时'))
  fireEvent.click(button('保存运行时'))
  await screen.findByText('请输入运行时名称')
  change('运行时名称', '远程')
  change('Daemon Base URL', 'https://user:pass@a.test')
  fireEvent.click(button('保存运行时'))
  await screen.findByText(/请输入有效的 HTTP/)
  change('Daemon Base URL', 'https://a.test')
  change('Bearer Token（可选）', 'fixture-A')
  fireEvent.click(button('保存运行时'))
  await card('远程').findByText('在线')
  fireEvent.click(card('远程').getByText('切换'))
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(
        ([url, init]) =>
          url.href === 'https://a.test/api/tasks' &&
          new Headers(init.headers).get('Authorization') === 'Bearer fixture-A',
      ),
    ).toBe(true),
  )
  fireEvent.click(card('远程').getByText('编辑'))
  change('Daemon Base URL', 'https://b.test/gateway')
  expect((screen.getByLabelText('Bearer Token（可选）') as HTMLInputElement).value).toBe('')
  fireEvent.click(button('保存运行时'))
  await card('远程').findByText(/401/)
  expect(
    fetch.mock.calls
      .filter(([url]) => url.hostname === 'b.test')
      .every(([, init]) => !new Headers(init.headers).has('Authorization')),
  ).toBe(true)
  fireEvent.click(card('远程').getByText('编辑'))
  change('Bearer Token（可选）', 'fixture-B')
  fireEvent.click(button('保存运行时'))
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(
        ([u, init]) =>
          u.href === 'https://b.test/gateway/api/tasks' &&
          new Headers(init.headers).get('Authorization') === 'Bearer fixture-B',
      ),
    ).toBe(true),
  )
  fireEvent.click(card('远程').getByText('编辑'))
  fireEvent.click(button('清除凭据'))
  await waitFor(() => expect(localStorage.getItem('hitch.token.https://b.test')).toBeNull())
  fireEvent.click(button('关闭'))
  expect(localStorage.getItem('hitch.token.https://a.test')).toBe('fixture-A')
  expect(localStorage.getItem('hitch.runtimes')).not.toContain('fixture-')
  fireEvent.click(card('远程').getByText('删除'))
  await card('开发机').findByText('当前活跃')
  expect(loadRuntimes().active).toBe('local')
  expect(card('开发机').queryByText('删除')).toBeNull()
})
it('probes both endpoints concurrently, reports CORS, refreshes and aborts probes on exit', async () => {
  localStorage.setItem('hitch.connection', JSON.stringify({ url: 'https://remote.test' }))
  const held: AbortSignal[] = []
  const fetch = vi.fn((url: URL, init: RequestInit) => {
    if (url.hostname === 'remote.test') throw new TypeError('Failed to fetch')
    return reply(url)
  })
  vi.stubGlobal('fetch', fetch)
  openSettings()
  await card('remote.test').findByText(/HITCH_CORS_ORIGINS/)
  expect(card('remote.test').getByText('离线')).toBeTruthy()
  await card(local.name).findByText('build-host · linux/x64')
  expect(card(local.name).getByText('codex · CLI 回退')).toBeTruthy()
  expect(card(local.name).getByText('antigravity · 原生 ACP')).toBeTruthy()
  vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
    if (url.origin === location.origin) {
      held.push(init.signal!)
      return new Promise<Response>(() => {})
    }
    return reply(url)
  })
  fireEvent.click(button('全部刷新'))
  expect(held).toHaveLength(2)
  fireEvent.click(button('对话'))
  expect(held.every((signal) => signal.aborted)).toBe(true)
})
it('backs off on network failures and timeouts and stops after recovery', async () => {
  vi.useFakeTimers()
  const start = Date.now()
  const attempts: number[] = []
  vi.stubGlobal('fetch', () => {
    attempts.push(Date.now() - start)
    if (attempts.length === 2) throw new DOMException('Timed out', 'TimeoutError')
    if (attempts.length < 5) throw new TypeError('Failed to fetch')
    return Response.json(health)
  })
  const client = new Client('')
  const { result } = renderHook(() => useResource(client, '/health'))
  await act(() => vi.advanceTimersByTimeAsync(999))
  expect(result.current.error).toContain('连接失败')
  await act(() => vi.advanceTimersByTimeAsync(30000))
  expect(attempts).toEqual([0, 1000, 3000, 8000, 13000])
  expect(result.current).toEqual({ data: health })
})

it('does not retry HTTP errors or parser exceptions and clears stale HTTP status', async () => {
  vi.useFakeTimers()
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'unavailable' }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({}))
  vi.stubGlobal('fetch', fetch)
  const client = new Client('')
  const parse = () => {
    throw new TypeError('Invalid runtime')
  }
  const { result, rerender } = renderHook(
    revision => useResource(client, runtimePath, revision, parse, true),
    { initialProps: 0 },
  )
  await act(() => vi.advanceTimersByTimeAsync(10000))
  expect(result.current.httpStatus).toBe(503)
  rerender(1)
  await act(() => vi.advanceTimersByTimeAsync(10000))
  expect(result.current.error).toContain('Invalid runtime')
  expect(result.current.httpStatus).toBeUndefined()
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('cancels pending retries and ignores late responses when the resource changes', async () => {
  vi.useFakeTimers()
  const client = new Client('')
  let release: (response: Response) => void
  const fetch = vi.fn((url: URL, init: RequestInit) => {
    if (url.pathname === '/offline') throw new TypeError('Failed to fetch')
    if (url.pathname === '/slow') {
      return new Promise<Response>(resolve => {
        release = resolve
      })
    }
    return Response.json(health)
  })
  vi.stubGlobal('fetch', fetch)
  const { result, rerender, unmount } = renderHook(
    ({ client, path }) => useResource(client, path),
    { initialProps: { client, path: '/offline' } },
  )
  await act(() => vi.advanceTimersByTimeAsync(0))
  rerender({ client, path: '/slow' })
  const signal = fetch.mock.calls[1]![1].signal!
  rerender({ client: new Client('/next'), path: '/slow' })
  expect(signal.aborted).toBe(true)
  await act(() => vi.advanceTimersByTimeAsync(0))
  await act(async () => release(Response.json({ pid: 999 })))
  expect(result.current.data).toEqual(health)
  rerender({ client, path: '/offline' })
  await act(() => vi.advanceTimersByTimeAsync(0))
  unmount()
  await act(() => vi.advanceTimersByTimeAsync(10000))
  expect(fetch).toHaveBeenCalledTimes(4)
})

it('marks cached probes offline on failure and online again after a successful retry', async () => {
  vi.useFakeTimers()
  let offline = false
  vi.stubGlobal('fetch', (url: URL) => {
    if (offline && url.pathname === '/health') throw new TypeError('Failed to fetch')
    return reply(url)
  })
  openSettings()
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(card(local.name).getByText('在线')).toBeTruthy()
  offline = true
  fireEvent.click(button('全部刷新'))
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(card(local.name).getByText('离线')).toBeTruthy()
  offline = false
  await act(() => vi.advanceTimersByTimeAsync(1000))
  expect(card(local.name).getByText('在线')).toBeTruthy()
  expect(card(local.name).queryByText(/连接失败/)).toBeNull()
})

it('shows a 401 over cached runtime data and waits for new credentials', async () => {
  vi.useFakeTimers()
  let rejected = 0
  let requireToken = false
  vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
    if (url.pathname === runtimePath && requireToken && !new Headers(init.headers).has('Authorization')) {
      rejected++
      return Response.json({ error: 'required' }, { status: 401 })
    }
    return reply(url)
  })
  openSettings()
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(card(local.name).getByText('在线')).toBeTruthy()
  requireToken = true
  fireEvent.click(button('全部刷新'))
  await act(() => vi.advanceTimersByTimeAsync(30000))
  expect(rejected).toBe(1)
  expect(card(local.name).getByText('鉴权失败')).toBeTruthy()
  expect(card(local.name).getByText(/Bearer Token.*401.*required/)).toBeTruthy()
  fireEvent.click(card(local.name).getByText('编辑'))
  change('Bearer Token（可选）', 'fixture-updated')
  fireEvent.click(button('保存运行时'))
  await act(() => vi.advanceTimersByTimeAsync(0))
  expect(card(local.name).getByText('在线')).toBeTruthy()
  expect(card(local.name).queryByText(/401/)).toBeNull()
})

it('shows detected modes and diagnostics and synchronizes engine changes in both directions', async () => {
  let state = runtime
  const posts: unknown[] = []
  vi.stubGlobal('fetch', (url: URL, init: RequestInit) => {
    if (init.body) {
      const body = JSON.parse(String(init.body))
      posts.push([url.pathname, body])
      if (body.autoConnect || body.cliPreset)
        state = {
          ...runtime,
          runtime: { driver: 'acp', cliPreset: body.cliPreset ?? 'antigravity' },
          autoConfigured: !!body.autoConnect,
        }
      return Response.json(state)
    }
    return reply(url, state)
  })
  openSettings()
  tab('ACP 与主 Agent')
  await screen.findByRole('region', { name: 'codex' })
  expect(card('codex').getByText('CLI 回退')).toBeTruthy()
  expect(card('antigravity').getByText('原生 ACP')).toBeTruthy()
  expect(card('codex').getByText(/环境变量覆写/)).toBeTruthy()
  expect(card('claude-code').getByText('未安装')).toBeTruthy()
  expect(card('claude-code').getByText('命令不在 PATH')).toBeTruthy()
  expect((card('claude-code').getByText('连接') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(button('重新探测 ACP'))
  await screen.findByText('探测完成 · ACP · codex')
  fireEvent.click(button('自动连接首选 ACP'))
  await waitFor(() => expect(button('切换主 Agent 引擎').textContent).toContain('antigravity'))
  fireEvent.click(card('codex').getByText('连接'))
  await waitFor(() => expect(button('切换主 Agent 引擎').textContent).toContain('codex'))
  fireEvent.click(button('切换主 Agent 引擎'))
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.click(within(dialog.getByRole('region', { name: 'antigravity' })).getByText('连接'))
  await waitFor(() => expect(card('antigravity').getByText('当前连接')).toBeTruthy())
  expect(posts).toEqual([
    [runtimePath + '/detect', { autoConnect: false }],
    [runtimePath + '/detect', { autoConnect: true }],
    [runtimePath, { driver: 'acp', cliPreset: 'codex' }],
    [runtimePath, { driver: 'acp', cliPreset: 'antigravity' }],
  ])
})
it.each([
  [400, '参数非法'],
  [409, '等待审批'],
  [502, '驱动运行失败'],
  [503, '驱动不可用'],
] as const)('explains HTTP %s and retains the daemon diagnostic', async (status, hint) => {
  vi.stubGlobal('fetch', (url: URL, init: RequestInit) =>
    init.body ? Response.json({ error: 'fixture diagnostic' }, { status }) : reply(url),
  )
  openSettings()
  tab('ACP 与主 Agent')
  fireEvent.click(button('自动连接首选 ACP'))
  const alert = await screen.findByText(/fixture diagnostic/)
  expect(alert.textContent).toContain(String(status))
  expect(alert.textContent).toContain(hint)
})
it('reports malformed runtime responses for both reads and mutations', async () => {
  vi.stubGlobal('fetch', (url: URL) =>
    url.pathname === runtimePath + '/detect'
      ? Response.json({ ...runtime, available: 'unknown' })
      : url.pathname === runtimePath
        ? Response.json({ ...runtime, running: 'unknown' })
        : reply(url),
  )
  openSettings()
  await card(local.name).findByText(/引擎响应格式无效.*running/)
  tab('ACP 与主 Agent')
  fireEvent.click(button('重新探测 ACP'))
  await screen.findByText(/引擎响应格式无效.*available/)
  expect(screen.queryByText(/探测完成/)).toBeNull()
})
it('keeps the selected approval and rejection draft across both sides of the desktop breakpoint', async () => {
  const rows = ['检查', '发布'].map(id => ({
    id, action_summary: id, source: 'main_agent_tool', task_id: null, created_at: 0, payload_json: '{}',
  }))
  vi.stubGlobal('innerWidth', 1280)
  vi.stubGlobal('fetch', () => Response.json(rows))
  render(<Approvals client={new Client('', '')} changed={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /发布/ }))
  fireEvent.click(button('驳回'))
  change('修改意见', '补充说明')

  vi.stubGlobal('innerWidth', 1023)
  fireEvent.resize(window)
  const sheet = within(await screen.findByRole('dialog', { name: '审批详情' }))
  expect(sheet.getByRole('heading', { name: '发布' })).toBeTruthy()
  expect(sheet.getByDisplayValue('补充说明')).toBeTruthy()
  change('修改意见', '补充说明和测试')

  vi.stubGlobal('innerWidth', 1024)
  fireEvent.resize(window)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByRole('button', { name: /发布/, pressed: true })).toBeTruthy()
  expect(screen.getByDisplayValue('补充说明和测试')).toBeTruthy()
})

it('filters events from a task link, clears the filter and copies expanded JSON', async () => {
  const filters: (string | null)[] = []
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } })
  vi.stubGlobal('fetch', (url: URL) => {
    if (url.pathname.endsWith('/stream'))
      return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } })
    filters.push(url.searchParams.get('taskId'))
    return Response.json([{
      seq: 7, task_id: 'task-7', event_type: 'approval_requested', created_at: 0, payload_json: '{"id":7}',
    }])
  })
  render(<Events client={new Client('')} />)
  fireEvent.click(await screen.findByText('task-7'))
  await screen.findByDisplayValue('task-7')
  fireEvent.click(button('清除任务过滤'))
  fireEvent.click(await screen.findByText('approval_requested'))
  fireEvent.click(button('复制 JSON'))
  await screen.findByText('已复制')
  expect(writeText).toHaveBeenCalledWith(JSON.stringify({ id: 7 }, null, 2))
  expect(filters).toEqual([null, 'task-7', null])
})

it('uses the switched daemon for nodes, approvals, task board, SSE and chat', async () => {
  localStorage.setItem(
    'hitch.runtimes',
    JSON.stringify({
      profiles: [local, { id: 'lab', name: '实验机', url: 'https://lab.test' }],
      active: 'local',
    }),
  )
  const requests: URL[] = []
  vi.stubGlobal('fetch', (url: URL) => {
    requests.push(url)
    if (url.pathname === '/api/nodes')
      return Response.json([
        { id: 'worker-lab', status: 'online', tags: [], activeRuns: 0, maxConcurrency: 4 },
      ])
    if (url.pathname.endsWith('/stream'))
      return new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } })
    if (url.pathname.endsWith('/prompt')) return Response.json({ text: '实验机已收到' })
    return reply(url)
  })
  openSettings()
  fireEvent.click(card('实验机').getByText('切换'))
  tab('计算节点与外观')
  await screen.findByText('worker-lab')
  requests.length = 0
  fireEvent.click(button('任务看板'))
  fireEvent.click(button('审批队列'))
  fireEvent.click(button('实时事件'))
  await screen.findByText('实时跟踪')
  fireEvent.click(button('对话'))
  change('消息', '确认目标')
  fireEvent.click(button('发送'))
  await screen.findByText('实验机已收到')
  expect(requests.map((url) => url.pathname)).toEqual(
    expect.arrayContaining([
      '/api/tasks',
      '/api/approvals',
      '/api/events',
      '/api/events/stream',
      '/api/main-agent/prompt',
    ]),
  )
  expect(requests.every((url) => url.origin === 'https://lab.test')).toBe(true)
})

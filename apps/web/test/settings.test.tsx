// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { App } from '../src/app'
import { loadRuntimes, local, runtimePath } from '../src/lib/runtimes'
import { ACP_PRESET_PRIORITY, type MainAgentRuntimeResponse } from '@hitch/shared'

declare const jsdom: { window: Window }
beforeEach(() => vi.stubGlobal('localStorage', jsdom.window.localStorage))
afterEach(() => {
  cleanup()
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

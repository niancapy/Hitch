// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Client } from '../src/lib/client'
import { Studio } from '../src/views/studio'

declare const jsdom: { window: Window }

beforeEach(() => vi.stubGlobal('sessionStorage', jsdom.window.sessionStorage))
afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  jsdom.window.sessionStorage.clear()
})

function workspace() {
  return {
    client: new Client('http://local.test'),
    runtime: { available: true, running: true, runtime: null, presets: [], providerApis: [], roles: [
      { id: 'dev', name: '开发', kind: 'specialist' as const, driver: 'acp' },
    ] },
    openTask: vi.fn(), logs: vi.fn(), onSelect: vi.fn(), fresh: 0,
    rail: document.body.appendChild(document.createElement('div')),
    heading: document.body.appendChild(document.createElement('div')),
  }
}

function mockSessions(prompt = Promise.resolve(Response.json({})), messages: { id: string; role: string; content_md: string }[] = []) {
  const rows = ['one', 'two'].map(id => ({ id, title: 'Session ' + id, attention_state: 'idle', cwd: '/' + id, role_id: 'main' }))
  vi.stubGlobal('fetch', async (url: URL) => {
    const path = url.pathname
    if (path.endsWith('/stream')) return new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
    if (path.endsWith('/sessions')) return Response.json(rows)
    if (path.endsWith('/approvals')) return Response.json([])
    if (path.endsWith('/prompt')) return prompt
    const session = rows.find(row => path.endsWith(row.id))
    return session ? Response.json({ session, messages, queuedPrompts: [] }) : new Response('Unknown session', { status: 404 })
  })
}

it('uses the code block margin for paragraph spacing and preserves code indentation', async () => {
  mockSessions(undefined, [{ id: 'm', role: 'assistant', content_md: '示例\n\n```ts\n  run()\n```\r\n\r\n说明' }])
  render(<Studio {...workspace()} visible />)
  fireEvent.click(await screen.findByText('Session one'))
  expect((await screen.findByText('示例')).textContent).toBe('示例')
  expect(screen.getByText('run()').textContent).toBe('  run()\n')
  expect(screen.getByText('说明').textContent).toBe('说明')
})

it('accepts native folders only for the local daemon and keeps the current draft when adding a project is cancelled', async () => {
  mockSessions()
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  vi.stubGlobal('chrome', { webview })
  const props = workspace()
  const view = render(<Studio {...props} client={new Client('')} visible />)
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '未发送' } })
  fireEvent.change(screen.getByLabelText('角色'), { target: { value: 'dev' } })
  fireEvent.click(screen.getByText('选择项目'))
  fireEvent.click(screen.getByText('浏览'))
  expect(webview.postMessage).toHaveBeenCalledWith('pickFolder')
  const directory = 'D:\\demo 项目'
  webview.dispatchEvent(Object.assign(new Event('message'), { data: directory }))
  fireEvent.click(screen.getByText('确定'))
  expect(screen.getByTitle(directory)).toBeTruthy()
  fireEvent.click(screen.getByLabelText('添加项目'))
  expect((screen.getByLabelText('项目目录') as HTMLInputElement).value).toBe('')
  fireEvent.click(screen.getByLabelText('关闭'))
  expect(screen.getByTitle(directory)).toBeTruthy()
  expect((screen.getByLabelText('角色') as HTMLSelectElement).value).toBe('dev')
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('未发送')
  view.rerender(<Studio {...props} visible />)
  fireEvent.click(screen.getByText('选择项目'))
  expect(screen.queryByText('浏览')).toBeNull()
})

it('restores the selected session and per-project drafts after reload and clears only the submitted text', async () => {
  mockSessions()
  const props = workspace()
  const first = render(<Studio {...props} visible />)
  fireEvent.click(await screen.findByLabelText('在 /two 新建对话'))
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '  项目草稿\n第二行 ' } })
  first.unmount()

  const second = render(<Studio {...props} visible />)
  expect(within(second.container).getByRole('button', { name: 'two' }).title).toBe('/two')
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('  项目草稿\n第二行 ')
  fireEvent.click(await within(props.rail).findByText('Session one'))
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '会话草稿' } })
  second.unmount()

  const third = render(<Studio {...props} visible />)
  expect(await within(props.heading).findByText('Session one')).toBeTruthy()
  expect(screen.getByDisplayValue('会话草稿')).toBeTruthy()
  fireEvent.click(screen.getByLabelText('发送'))
  await waitFor(() => expect(JSON.stringify(sessionStorage)).not.toContain('会话草稿'))
  third.unmount()

  const last = render(<Studio {...props} visible />)
  expect(await within(props.heading).findByText('Session one')).toBeTruthy()
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('')
  fireEvent.click(screen.getByLabelText('在 /two 新建对话'))
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('  项目草稿\n第二行 ')
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '' } })
  expect(JSON.stringify(sessionStorage)).not.toContain('项目草稿')
  last.rerender(<Studio {...props} visible fresh={1} />)
  expect(screen.getByText('选择项目')).toBeTruthy()
})

it('isolates drafts by daemon origin and normalized path and keeps them out of localStorage', async () => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage)
  mockSessions()
  const props = workspace()
  const studio = (url: string) => <Studio {...props} visible client={new Client(url, 'fixture-token')} />
  const view = render(studio('http://local.test/dev/?private=fixture-query'))
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '开发草稿' } })
  expect(JSON.stringify(localStorage)).not.toContain('开发草稿')
  expect(JSON.stringify(sessionStorage)).not.toContain('fixture-')
  view.rerender(studio('http://local.test/prod'))
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('')
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '生产草稿' } })
  view.rerender(studio('https://local.test/dev'))
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('')
  view.rerender(studio('http://local.test/dev'))
  expect(screen.getByDisplayValue('开发草稿')).toBeTruthy()
  view.rerender(studio('http://local.test/prod/'))
  expect(screen.getByDisplayValue('生产草稿')).toBeTruthy()
})

it('merges a failed send with new input in its original session even after switching', async () => {
  let rejectPrompt!: (response: Response) => void
  mockSessions(new Promise(resolve => { rejectPrompt = resolve }))
  const props = workspace()
  const view = render(<Studio {...props} visible />)
  fireEvent.click(await within(props.rail).findByText('Session one'))
  const input = screen.getByLabelText('消息')
  fireEvent.change(input, { target: { value: '  原文  ' } })
  fireEvent.click(screen.getByLabelText('发送'))
  fireEvent.change(input, { target: { value: '后来输入' } })
  fireEvent.click(within(props.rail).getByText('Session two'))
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '另一会话' } })
  rejectPrompt(new Response('发送失败', { status: 400 }))
  await waitFor(() => expect(JSON.stringify(sessionStorage)).toContain('原文'))
  expect(screen.getByDisplayValue('另一会话')).toBeTruthy()
  view.unmount()
  render(<Studio {...props} visible />)
  expect(screen.getByDisplayValue('另一会话')).toBeTruthy()
  fireEvent.click(await within(props.rail).findByText('Session one'))
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('  原文  \n后来输入')
})

it('returns a delayed failure to the original daemon after its workspace unmounts', async () => {
  let finish!: (response: Response) => void
  mockSessions(new Promise(resolve => { finish = resolve }))
  const props = workspace()
  const view = render(<Studio {...props} visible />)
  fireEvent.click(await within(props.rail).findByText('Session one'))
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '开发请求' } })
  fireEvent.click(screen.getByLabelText('发送'))
  view.rerender(<Studio {...props} visible client={new Client('http://local.test/prod')} />)
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '生产输入' } })
  finish(new Response('发送失败', { status: 400 }))
  await waitFor(() => expect(JSON.stringify(sessionStorage)).toContain('开发请求'))
  expect(screen.getByDisplayValue('生产输入')).toBeTruthy()
  view.rerender(<Studio {...props} visible />)
  expect(screen.getByDisplayValue('开发请求')).toBeTruthy()
})

it('ignores old or corrupt snapshots and recovers valid drafts from partially damaged data', () => {
  mockSessions()
  const props = workspace()
  const key = 'hitch.studio.http://local.test'
  for (const raw of ['{', 'null', '{"version":0,"drafts":{"new:":"旧格式"}}', JSON.stringify({ version: 1, selected: '\ud800' })]) {
    sessionStorage.setItem(key, raw)
    const view = render(<Studio {...props} visible />)
    expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('')
    view.unmount()
  }
  sessionStorage.setItem(key, JSON.stringify({
    version: 1, selected: 42, cwd: [], drafts: { 'new:': '保留', 'session:one': {}, unexpected: '无效' },
  }))
  render(<Studio {...props} visible />)
  expect(screen.getByDisplayValue('保留')).toBeTruthy()
  expect(JSON.parse(sessionStorage.getItem(key)!).drafts).toEqual({ 'new:': '保留' })
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '' } })
  expect(sessionStorage.getItem(key)).toBeNull()
})

it('falls back to the last new conversation when a saved session has been removed', async () => {
  mockSessions()
  sessionStorage.setItem('hitch.studio.http://local.test', JSON.stringify({
    version: 1, selected: 'removed', cwd: '/two', drafts: { 'new:/two': '项目输入' },
  }))
  render(<Studio {...workspace()} visible />)
  expect(await screen.findByDisplayValue('项目输入')).toBeTruthy()
})

it('keeps drafts editable in memory and warns when session storage is unavailable', async () => {
  mockSessions()
  const denied = () => { throw new DOMException('Denied', 'SecurityError') }
  vi.stubGlobal('sessionStorage', { getItem: denied, setItem: denied, removeItem: denied })
  const props = workspace()
  const view = render(<Studio {...props} visible />)
  expect(screen.getByRole('alert').textContent).toContain('草稿')
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '临时输入' } })
  fireEvent.click(await within(props.rail).findByText('Session one'))
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: '会话输入' } })
  fireEvent.click(within(props.rail).getByText('Session two'))
  fireEvent.click(within(props.rail).getByText('Session one'))
  expect(screen.getByDisplayValue('会话输入')).toBeTruthy()
  vi.stubGlobal('sessionStorage', jsdom.window.sessionStorage)
  view.rerender(<Studio {...props} visible client={new Client('http://local.test/other')} />)
  expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('')
  view.rerender(<Studio {...props} visible />)
  expect(screen.getByDisplayValue('会话输入')).toBeTruthy()
  expect(JSON.stringify(sessionStorage)).toContain('会话输入')
  view.rerender(<Studio {...props} visible fresh={1} />)
  expect(screen.getByDisplayValue('临时输入')).toBeTruthy()
})

it('loads older messages in order and refreshes only the list for other sessions', async () => {
  const session = { id: 'one', title: 'Coder', attention_state: 'idle', cwd: '/repo', role_id: 'dev' }
  const requests: string[] = []
  let feed!: ReadableStreamDefaultController<Uint8Array>
  vi.stubGlobal('fetch', async (url: URL) => {
    if (url.pathname.endsWith('/stream')) return new Response(new ReadableStream({ start(controller) { feed = controller } }),
      { headers: { 'Content-Type': 'text/event-stream' } })
    if (url.pathname.endsWith('/sessions')) return Response.json([session])
    if (url.pathname.endsWith('/approvals')) return Response.json([])
    requests.push(url.search)
    const older = url.searchParams.has('before')
    return Response.json({ session, queuedPrompts: [], hasMore: !older,
      messages: [{ id: older ? 'a' : 'b', role: 'user', content_md: older ? 'earlier' : 'recent' }] })
  })
  const props = workspace()
  render(<Studio {...props} visible />)
  fireEvent.click(await screen.findByText('Coder'))
  fireEvent.click(await screen.findByText('加载更早的消息'))
  expect((await screen.findByText('earlier')).compareDocumentPosition(screen.getByText('recent')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(screen.getByLabelText('回到最新消息'))
  expect(screen.queryByLabelText('回到最新消息')).toBeNull()
  session.title = 'Updated'
  const event = JSON.stringify({ payload_json: JSON.stringify({ sessionId: 'other', attention_state: 'done' }) })
  feed.enqueue(new TextEncoder().encode('event: chat_session_attention_changed\ndata: ' + event + '\n\n'))
  await within(props.rail).findByText('Updated')
  expect(requests).toEqual(['?limit=50', '?limit=50&before=b'])
  feed.close()
})

it('keeps the first message through a reconnect and ignores a late create response from the old workspace', async () => {
  mockSessions()
  const props = workspace()
  const view = render(<Studio {...props} visible />)
  fireEvent.click(await screen.findByLabelText('在 /one 新建对话'))
  let finish!: (session: { id: string }) => void
  const pending = new Promise<{ id: string }>(resolve => { finish = resolve })
  const request = vi.spyOn(props.client, 'request').mockReturnValueOnce(pending)
  const original = '  第一行\n尚未发送的正文  '
  const input = screen.getByLabelText('消息') as HTMLTextAreaElement
  const send = screen.getByLabelText('发送') as HTMLButtonElement
  fireEvent.change(input, { target: { value: original } })
  fireEvent.click(send)
  expect(input.value).toBe(original)
  expect(input.readOnly).toBe(true)
  expect(send.disabled).toBe(true)
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.click(send)
  fireEvent.click(screen.getByText('阅读代码'))
  expect(input.value).toBe(original)
  expect(request).toHaveBeenCalledTimes(1)
  const snapshot = sessionStorage.getItem('hitch.studio.http://local.test')!
  expect(JSON.parse(snapshot).drafts['new:/one']).toBe(original)

  view.unmount()
  expect(request.mock.calls[0]![2]?.aborted).toBe(true)
  const next = new Client('http://127.0.0.1:49153')
  sessionStorage.setItem('hitch.studio.' + next.base.origin, snapshot)
  render(<Studio {...props} client={next} visible />)
  await act(async () => { finish({ id: 'late' }) })
  expect(request).toHaveBeenCalledTimes(1)
  const restored = screen.getByLabelText('消息') as HTMLTextAreaElement
  expect(restored.value).toBe(original)
  expect(restored.readOnly).toBe(false)
})

it('keeps one copy after creation fails and retries without requiring a project', async () => {
  mockSessions()
  const props = workspace()
  render(<Studio {...props} visible />)
  await within(props.rail).findByText('Session one')
  const request = vi.spyOn(props.client, 'request').mockRejectedValueOnce(new Error('创建失败'))
  const input = screen.getByLabelText('消息') as HTMLTextAreaElement
  const original = '  重试消息\n第二行  '
  fireEvent.change(input, { target: { value: original } })
  fireEvent.keyDown(input, { key: 'Enter' })
  await screen.findByText('Error: 创建失败')
  expect(input.value).toBe(original)
  expect(input.readOnly).toBe(false)
  request.mockResolvedValueOnce({ id: 'one' })
  fireEvent.click(screen.getByLabelText('发送'))
  await within(props.heading).findByText('Session one')
  expect(request.mock.calls.filter(([, body]) => body).map(([path, body]) => [path, body])).toEqual([
    ['/api/main-agent/sessions', { title: '重试消息' }],
    ['/api/main-agent/sessions', { title: '重试消息' }],
    ['/api/main-agent/sessions/one/prompt', { text: original.trim(), mode: 'queue' }],
  ])
  await waitFor(() => expect(JSON.stringify(sessionStorage)).not.toContain('重试消息'))
})

it('keeps the newly selected project when an earlier session creation finishes', async () => {
  const rows = ['one', 'two'].map(id => ({ id, title: id, attention_state: 'idle', cwd: '/' + id, role_id: 'main' }))
  let finish!: (response: Response) => void
  const created = new Promise<Response>(resolve => { finish = resolve })
  const prompts: string[] = []
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname
    if (path.endsWith('/stream')) return new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
    if (path.endsWith('/sessions')) return init.body ? created : Response.json(rows)
    if (path.endsWith('/prompt')) prompts.push(path)
    if (path.endsWith('/approvals')) return Response.json([])
    return Response.json({ session: rows[0], messages: [], queuedPrompts: [] })
  })
  const props = workspace()
  const { container } = render(<Studio {...props} visible />)
  fireEvent.click(await screen.findByLabelText('在 /one 新建对话'))
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: 'first' } })
  fireEvent.click(screen.getByLabelText('发送'))
  fireEvent.click(screen.getByLabelText('在 /two 新建对话'))
  finish(Response.json({ ...rows[0], id: 'created' }))
  await waitFor(() => expect(prompts).toEqual(['/api/main-agent/sessions/created/prompt']))
  expect(within(container).getByRole('button', { name: 'two' }).getAttribute('title')).toBe('/two')
  expect(screen.getByText('今天想一起做什么？')).toBeTruthy()
})

it('keeps project actions available when folded and opens a fresh chat from the search toolbar', async () => {
  mockSessions()
  const props = workspace()
  const { container } = render(<Studio {...props} visible />)
  const rail = within(props.rail)
  const project = await rail.findByTitle('/one')
  expect(rail.queryByLabelText('收件箱')).toBeNull()
  expect(rail.getByRole('searchbox').getAttribute('type')).toBe('search')
  fireEvent.click(project)
  expect(project.getAttribute('aria-expanded')).toBe('false')
  expect(rail.queryByText('Session one')).toBeNull()
  expect(rail.getByText('Session two')).toBeTruthy()
  fireEvent.click(rail.getByLabelText('在 /one 新建对话'))
  expect(within(container).getByRole('button', { name: 'one' }).title).toBe('/one')
  fireEvent.click(rail.getByLabelText('新建对话'))
  expect(screen.getByText('选择项目')).toBeTruthy()
})

it('switches the open inspector with the available workspace width', async () => {
  mockSessions()
  const observe = vi.fn()
  const disconnect = vi.fn()
  let resize!: (width: number) => void
  vi.stubGlobal('ResizeObserver', class {
    observe = observe
    disconnect = disconnect
    constructor(callback: (entries: { contentRect: { width: number } }[]) => void) {
      resize = width => callback([{ contentRect: { width } }])
    }
  })
  const view = render(<Studio {...workspace()} visible />)
  expect(observe).toHaveBeenCalledWith(view.container.querySelector('.studio'))
  act(() => resize(1000))
  fireEvent.click(await screen.findByText('Session one'))
  fireEvent.click(screen.getByLabelText('会话上下文'))
  expect(screen.getByRole('complementary', { name: '会话上下文' })).toBeTruthy()
  act(() => resize(999))
  expect(await screen.findByRole('dialog', { name: '会话上下文' })).toBeTruthy()
  expect(screen.queryByRole('complementary')).toBeNull()
  view.unmount()
  expect(disconnect).toHaveBeenCalled()
})

it('opens approvals and failed tasks from the session inbox', async () => {
  const props = workspace()
  const openApprovals = vi.fn()
  vi.stubGlobal('fetch', async (url: URL) => url.pathname.endsWith('/stream')
    ? new Response('', { headers: { 'Content-Type': 'text/event-stream' } }) : Response.json([]))
  render(<Studio {...props} visible openApprovals={openApprovals} tasks={[
    { id: 'one', title: 'Review', status: 'awaiting_approval', updated_at: 1 },
    { id: 'two', title: 'Build', status: 'failed', updated_at: 2 },
  ]} />)
  fireEvent.click(screen.getByText('Review'))
  expect(openApprovals).toHaveBeenCalledWith('one')
  fireEvent.click(screen.getByText('Build'))
  expect(props.openTask).toHaveBeenCalledWith('two')
})

it('offers semantic session actions from the context menu', async () => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage)
  const rows = ['one', 'two'].map(id => ({ id, title: 'Session ' + id, attention_state: 'idle', cwd: '/' + id, role_id: 'main' }))
  const requests: [string, RequestInit][] = []
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
  const writeText = vi.fn().mockResolvedValue(undefined)
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit = {}) => {
    requests.push([url.pathname, init])
    if (url.pathname.endsWith('/stream')) return new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
    if (url.pathname.endsWith('/sessions') && !init.method) return Response.json(rows)
    if (url.pathname.endsWith('/approvals')) return Response.json([])
    const row = rows.find(item => url.pathname.endsWith('/' + item.id))
    if (row) return Response.json({ session: row, messages: [], queuedPrompts: [] })
    return Response.json({ ok: true })
  })
  try {
    const props = workspace()
    render(<Studio {...props} visible />)
    const session = (await within(props.rail).findByText('Session one')).closest('button')!
    fireEvent.contextMenu(session, { clientX: 20, clientY: 20 })
    fireEvent.click(screen.getByRole('menuitem', { name: '打开会话' }))
    await within(props.heading).findByText('Session one')
    fireEvent.contextMenu(session, { clientX: 20, clientY: 20 })
    fireEvent.click(screen.getByRole('menuitem', { name: '复制会话标识' }))
    expect(writeText).toHaveBeenCalledWith('one')
    fireEvent.contextMenu(session, { clientX: 20, clientY: 20 })
    fireEvent.click(screen.getByRole('menuitem', { name: '归档会话' }))
    expect(confirm).toHaveBeenCalled()
    fireEvent.contextMenu(session, { clientX: 20, clientY: 20 })
    fireEvent.click(screen.getByRole('menuitem', { name: '删除会话' }))
    await waitFor(() => expect(requests.map(([, init]) => init.method)).toEqual(expect.arrayContaining(['PATCH', 'DELETE'])))
    expect(requests.find(([, init]) => init.method === 'PATCH')?.[1].body).toBe(JSON.stringify({ archived: true }))
  } finally {
    confirm.mockRestore()
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})

it('pins blocked chats, queues and steers while working and approves in Quick-Chat', async () => {
  const rows = [{ id: 'one', title: 'Coder', attention_state: 'working', cwd: '/repo', role_id: 'dev' }, { id: 'two', title: 'Reviewer', attention_state: 'blocked', cwd: '/repo', role_id: 'main' }]
  const posted: [string, unknown][] = []
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname
    if (init.body) { posted.push([path, JSON.parse(String(init.body))]); return Response.json({}) }
    if (path.endsWith('/stream')) return new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
    if (path.endsWith('/sessions')) return Response.json(rows)
    if (path.endsWith('/approvals')) return Response.json([{ sessionId: 'two', id: 'check', action_summary: '确认修改' }])
    return Response.json({ session: rows.find(row => path.endsWith(row.id)), messages: [], queuedPrompts: [] })
  })
  const props = workspace()
  const view = render(<Studio {...props} visible />)
  expect(await screen.findByText('待处理')).toBeTruthy()
  expect(screen.getByText('Reviewer').compareDocumentPosition(screen.getByText('Coder')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(screen.getByText('Coder'))
  const input = screen.getByLabelText('消息')
  fireEvent.change(input, { target: { value: 'next' } })
  fireEvent.keyDown(input, { key: 'Enter' })
  fireEvent.change(input, { target: { value: 'now' } })
  fireEvent.click(screen.getByText('插队纠偏'))
  view.rerender(<Studio {...props} visible={false} />)
  fireEvent.click(within(screen.getByLabelText('Quick-Chat')).getByText('Reviewer'))
  fireEvent.click(await screen.findByText('批准'))
  expect(posted).toEqual([
    ['/api/main-agent/sessions/one/prompt', { text: 'next', mode: 'queue' }],
    ['/api/main-agent/sessions/one/prompt', { text: 'now', mode: 'steer' }],
    ['/api/approvals/check/decide', { status: 'approved', decision_note: '' }],
  ])
})

it('starts without reading history, scopes the first message to the chosen project and role, and restores a failed prompt', async () => {
  const rows = [
    { id: 'one', title: 'Alpha', cwd: '/a/repo', role_id: 'main', attention_state: 'idle' },
    { id: 'two', title: 'Beta', cwd: '/b/repo', role_id: 'dev', attention_state: 'idle' },
  ]
  const posted: unknown[] = []
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname
    if (init.body) {
      posted.push([path, JSON.parse(String(init.body))])
      if (path.endsWith('/sessions')) {
        const created = { ...rows[1]!, id: 'three', title: '写测试' }
        rows.unshift(created)
        return Response.json(created)
      }
      return new Response('发送失败', { status: 400 })
    }
    if (path.endsWith('/stream')) return new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
    if (path.endsWith('/sessions')) return Response.json(rows)
    if (path.endsWith('/approvals')) return Response.json([])
    return Response.json({ session: rows.find(row => path.endsWith(row.id)), messages: [], queuedPrompts: [] })
  })
  const props = workspace()
  render(<Studio {...props} visible />)
  expect(await screen.findAllByText('repo')).toHaveLength(2)
  expect(within(props.rail).getByTitle('/a/repo').textContent).toContain('/a')
  expect(within(props.rail).getByTitle('/b/repo').textContent).toContain('/b')
  expect(screen.getByText('今天想一起做什么？')).toBeTruthy()
  const search = screen.getByLabelText('搜索会话')
  fireEvent.change(search, { target: { value: 'Beta' } })
  expect(screen.queryByText('Alpha')).toBeNull()
  fireEvent.click(screen.getByLabelText('在 /b/repo 新建对话'))
  fireEvent.change(screen.getByLabelText('角色'), { target: { value: 'dev' } })
  const input = screen.getByLabelText('消息')
  fireEvent.change(input, { target: { value: '写测试\n覆盖边界' } })
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
  expect(posted).toEqual([])
  fireEvent.keyDown(input, { key: 'Enter' })
  await screen.findByRole('alert')
  expect(posted).toEqual([
    ['/api/main-agent/sessions', { cwd: '/b/repo', roleId: 'dev', title: '写测试' }],
    ['/api/main-agent/sessions/three/prompt', { text: '写测试\n覆盖边界', mode: 'queue' }],
  ])
  fireEvent.change(search, { target: { value: '' } })
  fireEvent.click(within(props.rail).getByText('Alpha'))
  expect(screen.queryByDisplayValue('写测试\n覆盖边界')).toBeNull()
  fireEvent.click(within(props.rail).getByText('写测试'))
  await waitFor(() => expect((screen.getByLabelText('消息') as HTMLTextAreaElement).value).toBe('写测试\n覆盖边界'))
  fireEvent.click(screen.getByLabelText('会话上下文'))
  const context = within(await screen.findByRole('dialog'))
  expect(context.getByText('Beta')).toBeTruthy()
  expect(context.queryByText('Alpha')).toBeNull()
})

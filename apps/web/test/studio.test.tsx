// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { Client } from '../src/lib/client'
import { Studio } from '../src/views/studio'

afterEach(() => { cleanup(); document.body.replaceChildren(); vi.unstubAllGlobals() })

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
  session.title = 'Updated'
  const event = JSON.stringify({ payload_json: JSON.stringify({ sessionId: 'other', attention_state: 'done' }) })
  feed.enqueue(new TextEncoder().encode('event: chat_session_attention_changed\ndata: ' + event + '\n\n'))
  await within(props.rail).findByText('Updated')
  expect(requests).toEqual(['?limit=50', '?limit=50&before=b'])
  feed.close()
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

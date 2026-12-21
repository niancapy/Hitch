// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Client } from '../src/lib/client'
import { base } from '../src/lib/sessions'
import { Studio } from '../src/views/studio'

afterEach(() => {
  cleanup()
  sessionStorage.clear()
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function workspace() {
  const rows = ['Alpha', 'Beta'].map(id => ({
    id, title: id, cwd: '/repo', role_id: 'main', attention_state: 'done', unread_count: 1, updated_at: 1,
  }))
  const reads: string[] = []
  let feed!: ReadableStreamDefaultController<Uint8Array>
  const stream = vi.fn(() => new Response(new ReadableStream<Uint8Array>({
    start(controller) { feed = controller },
  }), { headers: { 'Content-Type': 'text/event-stream' } }))
  const detail = vi.fn(async (session: typeof rows[number]) => Response.json({
    session, queuedPrompts: [], messages: [{ id: 'm', role: 'assistant', content_md: session.title + ' reply' }],
  }))
  vi.stubGlobal('fetch', async ({ pathname }: URL) => {
    if (pathname.endsWith('/stream')) return stream()
    if (pathname === '/api/approvals') return Response.json([])
    if (pathname === base) return Response.json(rows)
    const session = rows.find(row => pathname.startsWith(base + '/' + row.id))!
    if (pathname.endsWith('/read')) {
      reads.push(session.id)
      session.unread_count = 0
      session.attention_state = 'idle'
      return Response.json(session)
    }
    if (pathname.endsWith('/prompt')) return new Response('发送失败', { status: 500 })
    return detail(session)
  })
  const props = {
    client: new Client('http://local.test'), visible: true, fresh: 0,
    runtime: { available: true, running: true, runtime: null, presets: [], providerApis: [], roles: [] },
    openTask: vi.fn(), logs: vi.fn(), onSelect: vi.fn(), tasksChanged: vi.fn(),
    rail: document.body.appendChild(document.createElement('div')), heading: null,
  }
  return { props, rows, reads, stream, detail, get feed() { return feed } }
}

it('refreshes the board for work claimed and reviewed by another client', async () => {
  const ws = workspace()
  render(<Studio {...ws.props} />)
  await screen.findByText('Alpha')
  for (const event of ['bot_changed', 'board_changed', 'task_started', 'board_changed']) {
    await act(async () => ws.feed.enqueue(new TextEncoder().encode(`event: ${event}\ndata: {}\n\n`)))
  }
  expect(ws.props.tasksChanged).toHaveBeenCalledTimes(4)
  expect(ws.stream).toHaveBeenCalledTimes(1)
})

it('keeps a failed detail unread until retry succeeds and the page is visible', async () => {
  const { props, detail, reads } = workspace()
  detail.mockResolvedValueOnce(new Response('历史加载失败', { status: 500 }))
  render(<Studio {...props} />)
  fireEvent.click(await screen.findByText('Alpha'))
  await screen.findByText(/历史加载失败/)
  expect(reads).toEqual([])
  expect(within(props.rail).getByText('Alpha').closest('button')?.textContent).toContain('1')

  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await screen.findByText('Alpha reply')
  expect(screen.queryByText(/历史加载失败/)).toBeNull()
  expect(reads).toEqual([])
  hidden.mockReturnValue(false)
  fireEvent(document, new Event('visibilitychange'))
  fireEvent(document, new Event('visibilitychange'))
  await waitFor(() => expect(reads).toEqual(['Alpha']))
})

it.each(['updated_at', 'unread_count'] as const)('does not mark a visible session read with mismatched %s', async field => {
  const { props, rows, reads, detail } = workspace()
  const stale = { ...rows[0]!, [field]: 0 }
  detail.mockImplementationOnce(async () => Response.json({
    session: stale, queuedPrompts: [], messages: [{ id: 'old', role: 'assistant', content_md: '旧回复' }],
  }))
  const view = render(<Studio {...props} />)
  fireEvent.click(await screen.findByText('Alpha'))
  await screen.findByText('旧回复')
  fireEvent(document, new Event('visibilitychange'))
  expect(reads).toEqual([])
  expect(within(props.rail).getByText('Alpha').closest('button')?.textContent).toContain('1')
  view.rerender(<Studio {...props} workspaceRevision={1} />)
  await waitFor(() => expect(reads).toEqual(['Alpha']))
})

it('keeps old messages on refresh failure without acknowledging the new reply', async () => {
  const { props, rows, reads, detail } = workspace()
  const session = rows[0]!
  session.attention_state = 'idle'
  session.unread_count = 0
  const view = render(<Studio {...props} />)
  fireEvent.click(await screen.findByText('Alpha'))
  await screen.findByText('Alpha reply')
  session.attention_state = 'done'
  session.unread_count = 1
  session.updated_at++
  detail.mockResolvedValueOnce(new Response('刷新失败', { status: 500 }))
  view.rerender(<Studio {...props} workspaceRevision={1} />)
  await screen.findByText(/刷新失败/)
  expect(screen.getByText('Alpha reply')).toBeTruthy()
  expect(reads).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await waitFor(() => expect(reads).toEqual(['Alpha']))
})

it('invalidates a hidden snapshot on failed refresh even when the list is unchanged', async () => {
  const { props, reads, detail } = workspace()
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  const view = render(<Studio {...props} />)
  fireEvent.click(await screen.findByText('Alpha'))
  await screen.findByText('Alpha reply')
  detail.mockResolvedValueOnce(new Response('刷新失败', { status: 500 }))
  view.rerender(<Studio {...props} workspaceRevision={1} />)
  await screen.findByText(/刷新失败/)
  hidden.mockReturnValue(false)
  fireEvent(document, new Event('visibilitychange'))
  expect(reads).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await waitFor(() => expect(reads).toEqual(['Alpha']))
})

it('ignores a late response after selecting another session', async () => {
  const { props, rows, reads, detail } = workspace()
  let finish!: (response: Response) => void
  detail.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  render(<Studio {...props} />)
  fireEvent.click(await screen.findByText('Alpha'))
  fireEvent.click(screen.getByText('Beta'))
  await screen.findByText('Beta reply')
  await act(async () => finish(Response.json({ session: rows[0], messages: [], queuedPrompts: [] })))
  expect(reads).toEqual(['Beta'])
})

it('syncs the board on remote_claimed and once on reconnect without clearing a prompt error', async () => {
  const ws = workspace()
  const { props, stream } = ws
  render(<Studio {...props} />)
  fireEvent.click(await screen.findByText('Alpha'))
  await screen.findByText('Alpha reply')
  expect(props.tasksChanged).not.toHaveBeenCalled()
  await act(async () => ws.feed.enqueue(new TextEncoder().encode('event: remote_claimed\ndata: {}\n\n')))
  expect(props.tasksChanged).toHaveBeenCalledTimes(1)
  fireEvent.change(screen.getByLabelText('消息'), { target: { value: 'test' } })
  fireEvent.click(screen.getByLabelText('发送'))
  await screen.findByText(/发送失败/)

  vi.useFakeTimers()
  await act(async () => ws.feed.error(new Error('SSE disconnected')))
  expect(screen.getByText(/SSE disconnected/)).toBeTruthy()
  expect(screen.getByText(/发送失败/)).toBeTruthy()
  await act(async () => { vi.advanceTimersByTime(2000) })
  expect(stream).toHaveBeenCalledTimes(2)
  expect(props.tasksChanged).toHaveBeenCalledTimes(2)
  expect(screen.queryByText(/SSE disconnected/)).toBeNull()
  expect(screen.getByText(/发送失败/)).toBeTruthy()
})

it.each([401, 403])('stops SSE retries on HTTP %i until the client changes', async status => {
  const { props, stream } = workspace()
  stream.mockReturnValueOnce(new Response('凭据无效', { status }))
  vi.useFakeTimers()
  const view = render(<Studio {...props} />)
  await act(async () => {})
  expect(screen.getByText(/凭据无效/)).toBeTruthy()
  await act(async () => { vi.advanceTimersByTime(6000) })
  expect(stream).toHaveBeenCalledTimes(1)
  await act(async () => view.rerender(<Studio {...props} client={new Client('http://local.test', 'fixture')} />))
  expect(stream).toHaveBeenCalledTimes(2)
  expect(screen.queryByText(/凭据无效/)).toBeNull()
})

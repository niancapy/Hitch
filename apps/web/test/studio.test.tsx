// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { Client } from '../src/lib/client'
import { Studio } from '../src/views/studio'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('pins blocked chats, queues and steers while working and approves in Quick-Chat', async () => {
  const rows = [{ id: 'one', title: 'Coder', attention_state: 'working' }, { id: 'two', title: 'Reviewer', attention_state: 'blocked' }]
  const posted: [string, unknown][] = []
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname
    if (init.body) { posted.push([path, JSON.parse(String(init.body))]); return Response.json({}) }
    if (path.endsWith('/stream')) return new Response('', { headers: { 'Content-Type': 'text/event-stream' } })
    if (path.endsWith('/sessions')) return Response.json(rows)
    if (path.endsWith('/approvals')) return Response.json([{ sessionId: 'two', id: 'check', action_summary: '确认修改' }])
    return Response.json({ session: rows.find(row => path.endsWith(row.id)), messages: [], queuedPrompts: [] })
  })
  const props = { client: new Client('http://local.test'), runtime: { available: true, running: true, runtime: null, presets: [], providerApis: [], roles: [] }, openTask: vi.fn() }
  const view = render(<Studio {...props} visible />)
  expect(await screen.findByText('Needs You')).toBeTruthy()
  expect(screen.getByText('Reviewer').compareDocumentPosition(screen.getByText('Coder')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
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

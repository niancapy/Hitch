// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Client } from '../src/lib/client'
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
it.each(['approve', 'reject', 'conflict'])('refreshes the nullable-task approval after %s', async (mode) => {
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
    return Response.json({}, { status: mode === 'conflict' ? 409 : 200 })
  })
  render(<Approvals client={client} changed={() => {}} />)
  await screen.findByText('无关联任务')
  if (mode === 'reject') {
    fireEvent.click(screen.getByText('驳回'))
    fireEvent.change(screen.getByLabelText('修改意见'), { target: { value: '补充说明' } })
    fireEvent.click(screen.getByText('确认驳回'))
  } else fireEvent.click(screen.getByText('批准'))
  await screen.findByText('当前没有待审批事项')
  if (mode === 'conflict') expect(screen.getByRole('status').textContent).toContain('已由其他人处理')
})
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

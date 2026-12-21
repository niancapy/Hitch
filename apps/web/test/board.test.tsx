// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { BoardCard, BoardData } from '@hitch/shared'
import { Client } from '../src/lib/client'
import { Tasks } from '../src/views/tasks'
import { ContextMenu } from '../src/views/board'

declare const jsdom: { window: Window }
beforeEach(() => {
  vi.stubGlobal('localStorage', jsdom.window.localStorage)
  vi.stubGlobal('innerWidth', 800)
})
afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

const card: BoardCard = {
  id: 'c1', version: 1, title: '检查构建脚本', repo_path: '/app', goal_md: '核对产物',
  status: 'backlog', bot_id: null, task_id: null, note: '', created_at: 1, updated_at: 2,
}
const bot = { id: 'worker', name: '松鼠', role_id: 'dev', enabled: true, auto_review: false,
  instructions: '', projects: ['/app', '/lib'], version: 1 }
const task = { id: 't1', title: '原始任务', repo_path: '/app', status: 'completed', current_stage: 'completed',
  created_at: 1, updated_at: 2 }

function setup(data: Partial<BoardData>, tasks: typeof task[] = [], legacy = false) {
  const board = { bots: [bot], cards: [card], roles: [{ id: 'dev', name: '开发' }], review_available: true, ...data }
  const post = vi.fn((body: { action: string }) =>
    Response.json({ ...card, version: 2, status: body.action === 'todo' ? 'in_progress' : 'done' }))
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname === '/api/board') return legacy ? new Response('', { status: 404 }) : Response.json(board)
    if (url.pathname === '/api/main-agent/sessions') return Response.json([])
    if (url.pathname === '/api/tasks') return Response.json(tasks)
    if (url.pathname === '/api/tasks/t1') return Response.json({ task: tasks[0], runs: [], artifacts: [], timeline: [
      { event_type: 'board_changed', created_at: 3, payload_json: JSON.stringify({ card_id: 'c1', status: 'in_review', note: '请核对' }) },
    ] })
    if (url.pathname === '/api/board/cards/c1') return post(JSON.parse(String(init.body)))
    throw new Error('Unexpected request ' + url.pathname)
  })
  const props = { client: new Client('http://board.test'), logs: vi.fn(), openApprovals: vi.fn(), changed: vi.fn() }
  const view = render(<Tasks {...props} />)
  return { post, props, board, view }
}

it('places linked work once, preserves review status and opens the original task timeline', async () => {
  vi.stubGlobal('innerWidth', 1440)
  const { props } = setup({ cards: [{ ...card, status: 'in_review', task_id: 't1', bot_id: bot.id }] },
    [task, { ...task, id: 't2', repo_path: '/lib', title: '独立任务', status: 'running' }])
  const lane = await screen.findByRole('region', { name: '待审核' })
  expect(within(lane).getByText('检查构建脚本')).toBeTruthy()
  expect(screen.queryByText('原始任务')).toBeNull()
  expect(screen.getByRole('option', { name: 'app · /app' })).toBeTruthy()
  fireEvent.change(screen.getByLabelText('筛选项目'), { target: { value: '/app' } })
  expect(screen.queryByText('独立任务')).toBeNull()
  fireEvent.change(screen.getByLabelText('检索任务'), { target: { value: '松鼠' } })
  fireEvent.click(screen.getByText('列表'))
  fireEvent.click(screen.getByText('检查构建脚本'))
  const inspector = within(screen.getByRole('region', { name: '卡片详情' }))
  await inspector.findByText('施工完成', { selector: '[data-tone="completed"]' })
  expect(screen.queryByText('已验收')).toBeNull()
  fireEvent.click(screen.getByText('查看实时日志'))
  expect(props.logs).toHaveBeenCalledWith('t1')
  fireEvent.mouseDown(screen.getByRole('tab', { name: '时间线' }), { button: 0 })
  expect(screen.getByText(/待审核.*请核对/)).toBeTruthy()
})

it('docks the selected item across views, switches to a task and restores focus after resizing', async () => {
  vi.stubGlobal('innerWidth', 1120)
  setup({}, [task])
  for (const name of ['待排期', '待办', '施工中', '待审核', '需处理', '已完成']) {
    expect(await screen.findByRole('region', { name })).toBeTruthy()
  }
  fireEvent.click(screen.getByText(card.title))
  expect(screen.queryByRole('dialog')).toBeNull()
  const inspector = screen.getByRole('region', { name: '卡片详情' })
  expect(within(inspector).getByText(card.goal_md)).toBeTruthy()
  const views = within(screen.getByRole('group', { name: '任务视图' }))
  fireEvent.click(views.getByRole('button', { name: '列表', pressed: false }))
  expect(screen.getByRole('button', { name: /检查构建脚本/, pressed: true })).toBeTruthy()
  fireEvent.click(screen.getByText(task.title))
  const detail = within(screen.getByRole('region', { name: '任务详情' }))
  await detail.findByRole('heading', { name: task.title })
  fireEvent.click(detail.getByLabelText('关闭'))
  expect(document.activeElement?.id).toBe('board-item-t1')
  fireEvent.click(views.getByRole('button', { name: '看板', pressed: false }))
  fireEvent.click(screen.getByText(card.title))
  vi.stubGlobal('innerWidth', 800)
  fireEvent.resize(window)
  const sheet = screen.getByRole('dialog', { name: '卡片详情' })
  expect(within(sheet).getByText(card.goal_md)).toBeTruthy()
  fireEvent.click(within(sheet).getByLabelText('关闭'))
  await waitFor(() => expect(document.activeElement?.id).toBe('board-item-c1'))
})

it.each([true, false])('respects review availability in the menu and inspector (available=%s)', async available => {
  vi.stubGlobal('innerWidth', 1440)
  const { post } = setup({ cards: [{ ...card, status: 'in_review' }], review_available: available })
  const item = await screen.findByRole('button', { name: /检查构建脚本/ })
  fireEvent.click(item)
  fireEvent.contextMenu(item)
  const action = { name: '主 Agent 审核' }
  const review = screen.getByRole('button', action)
  const menu = screen.getByRole('menuitem', action)
  expect(review.matches(':disabled')).toBe(!available)
  expect(menu.matches(':disabled')).toBe(!available)
  fireEvent.click(menu)
  if (!available) {
    expect(post).not.toHaveBeenCalled()
    return
  }
  fireEvent.contextMenu(item)
  expect(review.matches(':disabled')).toBe(true)
  expect(screen.getByRole('menuitem', action).matches(':disabled')).toBe(true)
  await waitFor(() => expect(post).toHaveBeenCalledExactlyOnceWith({ version: 1, action: 'review' }))
})

it('allows only scheduling drops, posts the original version and displays the returned state', async () => {
  const { post, props } = setup({})
  const item = await screen.findByRole('button', { name: /检查构建脚本/ })
  const dataTransfer = { setData: vi.fn() }
  fireEvent.dragStart(item, { dataTransfer })
  fireEvent.drop(screen.getByRole('region', { name: '已完成' }), { dataTransfer })
  expect(post).not.toHaveBeenCalled()
  fireEvent.dragStart(item, { dataTransfer })
  const lane = screen.getByRole('region', { name: '待办' })
  expect(within(lane).getByText('松开以移入')).toBeTruthy()
  expect(fireEvent.dragOver(lane, { dataTransfer })).toBe(false)
  fireEvent.drop(lane, { dataTransfer })
  expect(post).toHaveBeenCalledWith({ action: 'todo', version: 1 })
  await within(screen.getByRole('region', { name: '施工中' })).findByText('检查构建脚本')
  expect(props.changed).toHaveBeenCalledOnce()
})

it('limits reassignment to enabled project bots and retries a returned card from the drawer', async () => {
  const { post } = setup({
    bots: [bot, { ...bot, id: 'off', name: '暂停', enabled: false }, { ...bot, id: 'other', name: '其他', projects: ['/lib'] }],
    cards: [{ ...card, status: 'changes_requested', note: '补测试' }],
  })
  fireEvent.click(await screen.findByText('检查构建脚本'))
  const drawer = within(screen.getByRole('dialog'))
  expect(drawer.getByText('补测试')).toBeTruthy()
  const select = drawer.getByLabelText('分配 Bot')
  expect(within(select).getAllByRole('option')).toHaveLength(2)
  fireEvent.change(select, { target: { value: 'worker' } })
  vi.stubGlobal('innerWidth', 1280)
  fireEvent.resize(window)
  const inspector = within(screen.getByRole('region', { name: '卡片详情' }))
  expect(inspector.getByDisplayValue('松鼠')).toBeTruthy()
  fireEvent.click(inspector.getByText('重新排期'))
  await waitFor(() => expect(post).toHaveBeenCalledWith({ action: 'todo', version: 1, bot_id: 'worker' }))
})

it.each([
  ['backlog', '开始施工', { action: 'todo', bot_id: null }, 'in_progress', '施工中'],
  ['todo', '移回待排期', { action: 'backlog' }, 'backlog', '待排期'],
  ['blocked', '重试', { action: 'todo', bot_id: null }, 'todo', '待办'],
  ['in_review', '主 Agent 审核', { action: 'review' }, 'reviewing', '主 Agent 审核中'],
  ['in_review', '人工通过', { action: 'approve' }, 'done', '已验收'],
] as const)('sends a versioned %s action via %s', async (status, button, change, result, caption) => {
  const { post } = setup({ cards: [{ ...card, status, version: 3 }] })
  post.mockReturnValueOnce(Response.json({ ...card, version: 4, status: result }))
  fireEvent.click(await screen.findByText(card.title))
  const drawer = within(screen.getByRole('dialog'))
  fireEvent.click(drawer.getByRole('button', { name: button }))
  await drawer.findByText(caption)
  expect(post).toHaveBeenCalledExactlyOnceWith({ version: 3, ...change })
})

it('keeps linked task approval and later remote review on the selected card across revisions', async () => {
  const tasks = [{ ...task, status: 'awaiting_approval' }]
  const { board, props, view } = setup({ cards: [{ ...card, status: 'in_progress', task_id: 't1' }] }, tasks)
  const lane = await screen.findByRole('region', { name: '需处理' })
  fireEvent.click(within(lane).getByText('待审批'))
  const drawer = within(screen.getByRole('dialog'))
  fireEvent.click(await drawer.findByText('去审批'))
  expect(props.openApprovals).toHaveBeenCalledWith('t1')
  board.cards = [{ ...card, status: 'in_review', task_id: 't1', version: 2 }]
  tasks[0] = task
  view.rerender(<Tasks {...props} revision={1} />)
  await drawer.findByText('人工通过')
  expect(drawer.queryByText('去审批')).toBeNull()
  expect(drawer.queryByText('已验收')).toBeNull()
})

it('offers card details, logs, approvals, and allowed state actions from the context menu', async () => {
  const tasks = [{ ...task, status: 'awaiting_approval' }]
  const { post, props } = setup({ cards: [{ ...card, status: 'in_review', task_id: 't1' }] }, tasks)
  const item = await screen.findByRole('button', { name: /检查构建脚本/ })
  fireEvent.contextMenu(item, { clientX: 20, clientY: 20 })
  expect(screen.getByRole('menuitem', { name: '打开详情' })).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: '查看日志' })).toBeTruthy()
  expect(screen.getByRole('menuitem', { name: '打开审批' })).toBeTruthy()
  fireEvent.click(screen.getByRole('menuitem', { name: '查看日志' }))
  expect(props.logs).toHaveBeenCalledWith('t1')
  fireEvent.contextMenu(item, { clientX: 20, clientY: 20 })
  fireEvent.click(screen.getByRole('menuitem', { name: '打开审批' }))
  expect(props.openApprovals).toHaveBeenCalledWith('t1')
  fireEvent.contextMenu(item, { clientX: 20, clientY: 20 })
  fireEvent.click(screen.getByRole('menuitem', { name: '人工通过' }))
  await waitFor(() => expect(post).toHaveBeenCalledWith({ action: 'approve', version: 1 }))
})

it('keeps a card context menu from bubbling to the workspace menu', () => {
  const outer = vi.fn()
  render(<div onContextMenu={outer}><ContextMenu actions={[{ label: '打开详情', onSelect: vi.fn() }]}>
    <button type="button">卡片</button>
  </ContextMenu></div>)
  fireEvent.contextMenu(screen.getByRole('button', { name: '卡片' }))
  expect(outer).not.toHaveBeenCalled()
})

it('surfaces unbound projects and passes the active project to the new card form', async () => {
  setup({ bots: [], cards: [{ ...card, status: 'todo' }] })
  await screen.findByText('等待绑定可用 Bot')
  fireEvent.change(screen.getByLabelText('筛选项目'), { target: { value: '/app' } })
  fireEvent.click(screen.getByText('新建卡片'))
  expect((screen.getByLabelText('项目目录') as HTMLInputElement).value).toBe('/app')
})

it('returns keyboard focus to the moved card on closing the drawer', async () => {
  setup({})
  fireEvent.click(await screen.findByText(card.title))
  const drawer = within(screen.getByRole('dialog'))
  fireEvent.click(drawer.getByText('开始施工'))
  await drawer.findByText('施工中')
  fireEvent.click(drawer.getByLabelText('关闭'))
  const lane = screen.getByRole('region', { name: '施工中' })
  await waitFor(() => expect(document.activeElement).toBe(within(lane).getByRole('button', { name: /检查构建脚本/ })))
})

it('requires a rejection reason, retains it on conflict and requests a refresh', async () => {
  const { post, props } = setup({ cards: [{ ...card, status: 'in_review' }], review_available: false })
  post.mockReturnValueOnce(new Response('已变更', { status: 409 }))
  fireEvent.click(await screen.findByText('检查构建脚本'))
  const drawer = within(screen.getByRole('dialog'))
  expect((drawer.getByText('主 Agent 审核').closest('button') as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(drawer.getByText('退回修改'))
  fireEvent.click(drawer.getByText('确认退回'))
  expect(post).not.toHaveBeenCalled()
  fireEvent.change(drawer.getByLabelText('退回原因'), { target: { value: '  缺少测试  ' } })
  fireEvent.click(drawer.getByText('确认退回'))
  await drawer.findByRole('alert')
  expect(post).toHaveBeenCalledWith({ action: 'reject', note: '缺少测试', version: 1 })
  expect(props.changed).toHaveBeenCalledOnce()
  expect((drawer.getByLabelText('退回原因') as HTMLTextAreaElement).value).toBe('  缺少测试  ')
  vi.stubGlobal('innerWidth', 1366)
  fireEvent.resize(window)
  const inspector = within(screen.getByRole('region', { name: '卡片详情' }))
  expect((inspector.getByLabelText('退回原因') as HTMLTextAreaElement).value).toBe('  缺少测试  ')
  fireEvent.click(inspector.getByText('取消'))
  expect(inspector.queryByLabelText('退回原因')).toBeNull()
})

it('falls back to the original task list and approvals on a legacy daemon', async () => {
  const { props } = setup({}, [{ ...task, status: 'awaiting_approval' }], true)
  fireEvent.click(await screen.findByText('原始任务'))
  fireEvent.click(await screen.findByText('去审批'))
  expect(props.openApprovals).toHaveBeenCalledWith('t1')
  expect(screen.queryByRole('alert')).toBeNull()
})

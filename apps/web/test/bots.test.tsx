// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { BoardCard, BoardData, Bot } from '@hitch/shared'
import { Client } from '../src/lib/client'
import { BotManager, NewCard } from '../src/views/bots'

const client = new Client('')
const bot: Bot = {
  id: 'b1', version: 2, name: '开发助手', projects: ['/app', '/api'], role_id: 'dev',
  enabled: true, auto_review: false, instructions: '运行测试',
}
const card: BoardCard = {
  id: 'c1', version: 1, title: '排序', goal_md: '按名称排序', bot_id: bot.id, repo_path: '/app',
  status: 'in_progress', task_id: 'task1', note: '', created_at: 1, updated_at: 1,
}
const data: BoardData = {
  roles: [{ id: 'dev', name: '开发' }], cards: [card], review_available: true,
  bots: [bot, { ...bot, id: 'b2', name: '文档助手', projects: ['/docs'] },
    { ...bot, id: 'b3', name: '暂停助手', enabled: false }],
}
const empty = { ...data, bots: [], cards: [] }
const post = vi.fn<(path: string, body: unknown) => Response>()
beforeEach(() => {
  post.mockReset()
  vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
    if (url.pathname === '/api/main-agent/sessions') return Response.json([{ cwd: '/session' }, { cwd: '/session' }])
    return post(url.pathname, JSON.parse(String(init.body)))
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function click(name: string) {
  fireEvent.click(screen.getByRole('button', { name }))
}
function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

it('binds session and native desktop paths once and saves a new Bot with automatic review off', async () => {
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  vi.stubGlobal('chrome', { webview })
  const changed = vi.fn()
  post.mockReturnValue(Response.json(bot))
  render(<BotManager client={client} data={empty} changed={changed} />)
  click('Bot 管理')
  click('新建 Bot')
  fill('Bot 名称', '开发助手')
  fill('角色', 'dev')
  fireEvent.click(await screen.findByLabelText('/session'))
  click('浏览')
  expect(webview.postMessage).toHaveBeenCalledWith('pickFolder')
  webview.dispatchEvent(new MessageEvent('message', { data: 'C:\\repo' }))
  click('添加')
  fill('项目目录', 'C:\\repo')
  click('添加')
  expect(screen.getByText('已选 2')).toBeTruthy()
  fill('工作指令', '运行测试')
  click('创建 Bot')
  await waitFor(() => expect(changed).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith('/api/bots', {
    name: '开发助手', role_id: 'dev', projects: ['/session', 'C:\\repo'],
    instructions: '运行测试', enabled: true, auto_review: false,
  })
})

it('shows activity and preserves the opening version and draft through an edit conflict', async () => {
  const changed = vi.fn()
  post.mockReturnValueOnce(Response.json({ error: 'conflict' }, { status: 409 })).mockReturnValueOnce(Response.json(bot))
  const view = render(<BotManager client={client} data={data} changed={changed} />)
  click('Bot 管理')
  for (const [status, tone] of [['工作中', 'running'], ['待命', 'online'], ['已暂停', 'paused']] as const) {
    expect(screen.getByText(status).dataset.tone).toBe(tone)
  }
  click('编辑 开发助手')
  fill('Bot 名称', '改名')
  fireEvent.click(screen.getByLabelText('/app'))
  fireEvent.click(screen.getByLabelText('启用 Bot'))
  fireEvent.click(screen.getByLabelText('完成后自动送主 Agent 审核'))
  view.rerender(<BotManager client={client} data={{ ...data, bots: [{ ...bot, version: 3 }] }} changed={changed} />)
  click('保存修改')
  expect((await screen.findByRole('alert')).textContent).toContain('已被更新')
  expect(screen.getByDisplayValue('改名')).toBeTruthy()
  expect(post).toHaveBeenCalledWith('/api/bots/b1', {
    name: '改名', version: 2, role_id: 'dev', projects: ['/api'], enabled: false, auto_review: true, instructions: '运行测试',
  })
  click('返回列表')
  click('编辑 开发助手')
  fireEvent.click(screen.getByLabelText('启用 Bot'))
  click('保存修改')
  await waitFor(() => expect(screen.queryByText('保存修改')).toBeNull())
  expect(post).toHaveBeenLastCalledWith('/api/bots/b1', expect.objectContaining({ version: 3, enabled: false }))
})

it('creates backlog cards without a Bot, checks absolute paths and keeps the SSH picker remote', async () => {
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  const listen = vi.spyOn(webview, 'addEventListener')
  vi.stubGlobal('chrome', { webview })
  vi.stubGlobal('__HITCH_REMOTE__', true)
  const created = vi.fn()
  const result = { ...card, bot_id: null, status: 'backlog', task_id: null }
  post.mockReturnValue(Response.json(result))
  render(<NewCard client={client} data={empty} project="" created={created} />)
  click('新建卡片')
  expect(screen.getByRole('group', { name: '初始状态' })).toBeTruthy()
  expect(screen.getByRole('radio', { name: '待排期', checked: true })).toBeTruthy()
  expect(screen.queryByText('浏览')).toBeNull()
  expect(listen).not.toHaveBeenCalled()
  expect(screen.getByPlaceholderText('输入远端项目的绝对路径')).toBeTruthy()
  fill('标题', card.title)
  fill('说明', card.goal_md)
  fill('项目目录', 'repo')
  click('创建卡片')
  expect(screen.getByRole('alert').textContent).toContain('绝对路径')
  expect(post).not.toHaveBeenCalled()
  fill('项目目录', '/app')
  click('创建卡片')
  await waitFor(() => expect(created).toHaveBeenCalledWith(result))
  expect(post).toHaveBeenCalledWith('/api/board/cards', {
    title: card.title, goal_md: card.goal_md, repo_path: '/app', bot_id: null, status: 'backlog',
  })
})

it('updates the matching Bots and scheduling hint immediately after a desktop folder selection', async () => {
  const webview = Object.assign(new EventTarget(), { postMessage: vi.fn() })
  vi.stubGlobal('chrome', { webview })
  const created = vi.fn()
  const repo = 'C:\\repo'
  const desktop = { ...data, bots: [...data.bots, { ...bot, id: 'b4', name: '桌面助手', projects: [repo] }] }
  post.mockReturnValue(Response.json({ ...card, repo_path: repo, bot_id: 'b4' }))
  render(<NewCard client={client} data={desktop} project="/docs" created={created} />)
  click('新建卡片')
  fill('标题', card.title)
  fill('说明', card.goal_md)
  fill('执行 Bot', 'b2')
  fireEvent.click(screen.getByLabelText('待办'))
  click('浏览')
  act(() => { webview.dispatchEvent(new MessageEvent('message', { data: 'C:\\other' })) })
  expect(screen.getByRole('status').textContent).toContain('暂无可用 Bot')
  expect(screen.getByDisplayValue('自动匹配')).toBeTruthy()
  click('浏览')
  act(() => { webview.dispatchEvent(new MessageEvent('message', { data: repo })) })
  expect(screen.queryByText('文档助手')).toBeNull()
  expect(screen.getByRole('status').textContent).not.toContain('暂无可用 Bot')
  fill('执行 Bot', 'b4')
  click('创建卡片')
  await waitFor(() => expect(created).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith('/api/board/cards', expect.objectContaining({ repo_path: repo, bot_id: 'b4' }))
})

it('limits assignment to enabled project Bots, clears old selections and explains immediate scheduling', async () => {
  const created = vi.fn()
  post.mockReturnValue(Response.json(card))
  render(<NewCard client={client} data={data} project="/docs" created={created} />)
  click('新建卡片')
  expect(screen.getByDisplayValue('/docs')).toBeTruthy()
  fill('标题', card.title)
  fill('说明', card.goal_md)
  fill('执行 Bot', 'b2')
  fill('项目目录', '/app')
  expect(screen.getByDisplayValue('自动匹配')).toBeTruthy()
  expect(screen.queryByText('文档助手')).toBeNull()
  expect(screen.queryByText('暂停助手')).toBeNull()
  fill('执行 Bot', 'b1')
  fireEvent.click(screen.getByLabelText('待办'))
  expect(screen.getByRole('status').textContent).toContain('自动领取')
  click('创建卡片')
  await waitFor(() => expect(created).toHaveBeenCalledWith(card))
  expect(post).toHaveBeenCalledWith('/api/board/cards', {
    title: card.title, goal_md: card.goal_md, repo_path: '/app', bot_id: 'b1', status: 'todo',
  })
})

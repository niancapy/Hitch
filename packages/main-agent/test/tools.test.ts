import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createMainAgentTools, type MainAgentToolsOptions } from '../src/index.js'
import { board, vault, memory, root } from './fixture.js'

function caller(options: Partial<MainAgentToolsOptions> = {}) {
  const tools = createMainAgentTools({ role: vault.roles.get('main')!, memory, board, ...options })
  return async (name: string, args = {}) => (await tools.find(tool => tool.name === name)!.execute('call', args)).details
}

it('reads, writes, lists and searches through the configured tools', async () => {
  const call = caller()
  await call('memory_write', { path: 'note', content: 'hello' })
  expect(await call('memory_list')).toEqual(['note'])
  expect(await call('memory_read', { path: 'note' })).toBe('hello')
  expect(await call('memory_search', { query: 'HELLO' })).toMatchObject([{ path: 'note', score: 1 }])
  await expect(call('memory_write', { path: 'note' })).rejects.toThrow()
})
it('queries SQLite tasks, associated runs and the latest artifact index', async () => {
  const call = caller()
  const task = board.tasks.create({ title: 'T', goal_md: 'G', created_by: 'me', worktree_path: root })
  const run = board.runs.start({ task_id: task.id, role_id: 'coder', node_id: 'local', driver_type: 'acp', compiled_config_hash: 'hash' })
  const data = { task_id: task.id, title: 'Plan', kind: 'plan' as const, content_md: 'draft', created_by_role: 'coder' }
  board.artifacts.write(data)
  const artifact = board.artifacts.write({ ...data, content_md: 'final' })
  expect(await call('squad_list_tasks', { status: task.status })).toEqual([task])
  expect(await call('squad_get_task', { taskId: task.id })).toEqual({ task, runs: [run],
    artifacts: [{ id: artifact.id, kind: 'plan', title: 'Plan', version: 2 }] })
  expect(await call('squad_read_artifact', { artifactId: artifact.id })).toEqual(artifact)
})
it('lists board cards by status and project without dispatching or exposing Bot instructions', async () => {
  const other = join(root, 'other')
  const bot = board.kanban.createBot({ name: 'Builder', role_id: 'coder', projects: [root, other],
    enabled: true, auto_review: false, instructions: 'private Bot instructions' })
  const task = board.tasks.create({ title: 'Fix', goal_md: 'Fix login', repo_path: root, created_by: 'bot:' + bot.id })
  const input = { title: task.title, goal_md: task.goal_md, repo_path: root, bot_id: bot.id, status: 'todo' as const }
  const card = board.kanban.createCard(input)
  const review = board.kanban.updateCard(card.id, card.version, {
    status: 'in_review', task_id: task.id, note: 'Login regression test passed',
  })!
  const queued = board.kanban.createCard({ ...input, bot_id: null })
  board.kanban.createCard({ ...input, repo_path: other })
  const before = board.kanban.cards()
  const dispatchPlaybook = vi.fn()
  const call = caller({ dispatcher: { dispatchPlaybook } })
  const all = await call('squad_list_board')
  expect(all).toHaveLength(3)
  expect(JSON.stringify(all)).not.toContain(bot.instructions)
  expect(await call('squad_list_board', { status: 'todo' })).toHaveLength(2)
  expect(await call('squad_list_board', { project: root })).toHaveLength(2)
  expect(await call('squad_list_board', { project: root, status: 'todo' }))
    .toMatchObject([{ id: queued.id, bot_name: null, task_id: null }])
  expect(await call('squad_list_board', { project: root, status: 'in_review' })).toEqual([{
    id: review.id, title: task.title, goal_md: task.goal_md, repo_path: root, status: 'in_review',
    bot_id: bot.id, bot_name: bot.name, task_id: task.id, note: review.note,
  }])
  expect(await call('squad_list_board', { project: other, status: 'in_review' })).toEqual([])
  expect(board.kanban.cards()).toEqual(before)
  expect(dispatchPlaybook).not.toHaveBeenCalled()
})
it('validates board filters and applies the same status permission as task listing', async () => {
  const call = caller()
  for (const args of [{ project: './relative' }, { project: root + '\0' }, { status: 'completed' }, { action: 'approve' }])
    await expect(call('squad_list_board', args)).rejects.toThrow()
  const role = vault.roles.get('main')!
  role.permissions.require_approval.push('squad:status')
  for (const tool of ['squad_list_tasks', 'squad_list_board'])
    await expect(call(tool)).rejects.toThrow('squad:status: approval handler is required')
})
it('requires explicit approval before dispatch and preserves decision notes', async () => {
  const args = { playbookId: 'p', title: 'T', goalMd: 'G' }
  const result = { taskId: 'task', status: 'running', currentStage: 'plan' }
  const dispatcher = { dispatchPlaybook: vi.fn(async () => result) }
  const dispatch = (options: Partial<MainAgentToolsOptions>) => caller({ dispatcher, ...options })('squad_dispatch_playbook', args)
  await expect(dispatch({})).rejects.toThrow('approval handler')
  for (const status of ['rejected', 'expired'] as const) {
    await expect(dispatch({ toolApprovalHandler: { requestApproval: async () => ({ status, decisionNote: 'revise' }) } })).rejects.toThrow('revise')
  }
  expect(dispatcher.dispatchPlaybook).toHaveBeenCalledTimes(0)
  const requestApproval = vi.fn(async () => ({ status: 'approved' as const }))
  expect(await dispatch({ toolApprovalHandler: { requestApproval } })).toEqual(result)
  expect(requestApproval).toHaveBeenCalledWith({ actionSummary: 'squad:dispatch_playbook', payload: args })
  expect(dispatcher.dispatchPlaybook).toHaveBeenCalledWith(args)
  await expect(dispatch({ dispatcher: undefined, toolApprovalHandler: { requestApproval } })).rejects.toThrow('dispatcher')
})
it('lists and decides approvals through SQLite or the injected controller', async () => {
  const task = board.tasks.create({ title: 'T', goal_md: 'G', created_by: 'me' })
  const row = board.approvals.createPending({ task_id: task.id, source: 'playbook_gate', action_summary: 'ship', payload_json: '{}' })
  const toolApprovalHandler = { requestApproval: async () => ({ status: 'approved' as const }) }
  const approvalController = { listPending: vi.fn(() => []), decide: vi.fn(() => row) }
  const args = { approvalId: row.id, decision: 'rejected', decisionNote: 'revise' }
  const injected = caller({ toolApprovalHandler, approvalController })
  expect(await injected('squad_list_approvals')).toEqual([])
  await injected('squad_decide_approval', args)
  expect(approvalController.decide).toHaveBeenCalledWith(row.id, { status: 'rejected', decisionNote: 'revise', decidedVia: 'main-agent' })
  const call = caller({ toolApprovalHandler })
  expect(await call('squad_list_approvals')).toEqual([row])
  expect(await call('squad_decide_approval', args)).toMatchObject({ id: row.id, status: 'rejected', decision_note: 'revise' })
  expect(await call('squad_list_approvals')).toEqual([])
})

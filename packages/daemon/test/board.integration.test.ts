import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AcpSessionDriver } from '@hitch/core-drivers'
import { createBlackboard } from '@hitch/core-blackboard'
import { BoardDataSchema, type BoardCard, type BoardCardInput, type Bot } from '@hitch/shared'
import { createDaemon, type HitchDaemon } from '../src/index.js'

let daemon: HitchDaemon, root: string, first: string, second: string, url: string
const headers = { Authorization: 'Bearer board-fixture' }
const post = (path: string, data: unknown) => fetch(url + '/api/' + path, {
  method: 'POST', headers, body: JSON.stringify(data),
})
const get = async () => BoardDataSchema.parse(await (await fetch(url + '/api/board', { headers })).json())
const act = (card: BoardCard, action: string, note?: string) =>
  post('board/cards/' + card.id, { version: card.version, action, note })
const bot = () => ({ name: 'Builder', role_id: 'coder', enabled: true, auto_review: false,
  projects: [first, second], instructions: 'Focus on tests' })
const input = (repo_path: string): BoardCardInput => ({ title: 'Build', goal_md: 'Create implementation.js',
  repo_path, bot_id: null, status: 'todo' })
const reviewer = vi.fn(async (_prompt: string) => ({ text: JSON.stringify({ status: 'done', note: '通过' }) }))
const prompts: string[] = []
async function start(withReviewer = true, maxConcurrentPlaybooks = 2) {
  const mock = fileURLToPath(new URL('../../core-orchestrator/test/mock-acp.mjs', import.meta.url))
  daemon = createDaemon({
    config: { repoRoot: root, vaultDir: fileURLToPath(new URL('../../../vault', import.meta.url)),
      port: 0, authToken: 'board-fixture', maxConcurrentPlaybooks },
    env: { PATH: '' }, mainAgent: withReviewer ? { prompt: reviewer } : undefined,
    driverFactory() {
      const driver = new AcpSessionDriver({ command: process.execPath, args: [mock] })
      const prompt = driver.prompt.bind(driver)
      driver.prompt = (text, options) => { prompts.push(text); return prompt(text, options) }
      return driver
    },
  })
  url = (await daemon.start()).url
}
function project(name: string) {
  const cwd = join(root, name)
  mkdirSync(join(cwd, 'src'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd, timeout: 10000, stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(cwd, '.gitignore'), '.hitch/\n.runtime/\n')
  git('add', '.gitignore')
  git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-m', 'base')
  return cwd
}
beforeEach(() => {
  prompts.length = 0
  reviewer.mockClear()
  root = mkdtempSync(join(realpathSync.native(tmpdir()), 'hitch-board-'))
  first = project('Project One')
  second = project('项目二')
})
afterEach(async () => {
  try { await daemon?.close() } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }) }
})
async function waitForCard(id: string, status: BoardCard['status']) {
  return vi.waitFor(async () => {
    const card = (await get()).cards.find(item => item.id === id)!
    expect(card.status).toBe(status)
    return card
  }, { timeout: 12000 })
}

it('protects bindings, normalizes subdirectories and rejects stale or invalid transitions', async () => {
  await start(false)
  expect((await fetch(url + '/api/board')).status).toBe(401)
  expect((await post('bots', { ...bot(), role_id: 'main' })).status).toBe(400)
  expect((await post('bots', { ...bot(), projects: [first, join(first, 'src')] })).status).toBe(400)
  expect((await post('bots', { ...bot(), projects: [root] })).status).toBe(400)
  if (process.platform === 'win32') {
    expect((await post('board/cards', input(first.slice(2).replaceAll('\\', '/')))).status).toBe(400)
  }
  const saved: Bot = await (await post('bots', { ...bot(), projects: [join(first, 'src')], enabled: false })).json()
  expect(saved.projects).toEqual([first])
  expect((await post('board/cards', { ...input(second), bot_id: saved.id })).status).toBe(400)
  expect((await post('board/cards', { ...input(second), status: 'done' })).status).toBe(400)
  const card: BoardCard = await (await post('board/cards', input(second))).json()
  expect(card.status).toBe('todo')
  expect((await act(card, 'approve')).status).toBe(409)
  expect((await act(card, 'backlog')).ok).toBe(true)
  expect((await act(card, 'backlog')).status).toBe(409)
  expect(await get()).toMatchObject({ review_available: false, cards: [{ status: 'backlog', task_id: null }] })
}, 15000)

it('takes one ready card per bot across projects, preserves the worktree and replays review feedback', async () => {
  await start()
  const saved: Bot = await (await post('bots', { ...bot(), enabled: false })).json()
  const one: BoardCard = await (await post('board/cards', { ...input(first), bot_id: saved.id })).json()
  const two: BoardCard = await (await post('board/cards', input(second))).json()
  expect((await get()).cards.map(card => card.status)).toEqual(['todo', 'todo'])
  await daemon.close()
  await start()
  const enable = () => post('bots/' + saved.id, { ...bot(), version: saved.version })
  const edits = await Promise.all([enable(), enable()])
  expect(edits.map(res => res.status).sort()).toEqual([200, 409])
  expect((await get()).cards.map(card => card.status)).toEqual(['in_progress', 'todo'])
  const completed = await waitForCard(one.id, 'in_review')
  const next = await waitForCard(two.id, 'in_review')
  expect(completed.note).toContain('diff_summary')
  expect(next.bot_id).toBe(saved.id)
  expect(prompts).toHaveLength(2)
  expect(prompts[0]).toContain('Focus on tests')
  expect(reviewer).not.toHaveBeenCalled()
  expect((await act(completed, 'reject', ' ')).status).toBe(400)
  const rejected: BoardCard = await (await act(completed, 'reject', '请覆盖超时路径')).json()
  expect(rejected.status).toBe('changes_requested')
  const claims = await Promise.all([act(rejected, 'todo'), act(rejected, 'todo')])
  expect(claims.map(res => res.status).sort()).toEqual([200, 409])
  const revised = await waitForCard(one.id, 'in_review')
  expect(revised.task_id).toBe(completed.task_id)
  expect(prompts[2]).toContain('请覆盖超时路径')
  expect((await act(revised, 'review')).ok).toBe(true)
  expect((await post('main-agent/runtime', { driver: 'acp', cliPreset: 'codex' })).status).toBe(409)
  expect((await waitForCard(one.id, 'done')).note).toContain('通过')
  expect(reviewer).toHaveBeenCalledOnce()
  expect(reviewer.mock.calls[0]![0]).toContain('implementation.js')
  expect(reviewer.mock.calls[0]![0]).toContain('请覆盖超时路径')
  expect((await act(next, 'approve')).ok).toBe(true)
  expect(await (await fetch(url + '/api/tasks', { headers })).json()).toMatchObject([
    { id: completed.task_id, repo_path: first }, { id: next.task_id, repo_path: second },
  ])
  const detail = await (await fetch(url + '/api/tasks/' + revised.task_id, { headers })).json()
  expect(detail.runs).toHaveLength(2)
  expect(detail.timeline).toContainEqual(expect.objectContaining({ event_type: 'board_changed' }))
}, 45000)

it('holds failed reviews for retry, records suggested revisions and stops after one automatic review', async () => {
  await start()
  await post('bots', { ...bot(), auto_review: true })
  reviewer.mockResolvedValueOnce({ text: 'not a verdict' })
  const card: BoardCard = await (await post('board/cards', input(first))).json()
  const failed = await vi.waitFor(async () => {
    const row = (await get()).cards[0]!
    expect(row).toMatchObject({ id: card.id, status: 'in_review', note: expect.stringContaining('审核失败') })
    return row
  }, { timeout: 12000 })
  reviewer.mockResolvedValueOnce({ text: JSON.stringify({ status: 'changes_requested', note: '补充测试' }) })
  await act(failed, 'review')
  expect((await waitForCard(card.id, 'changes_requested')).note).toContain('补充测试')
  expect(reviewer).toHaveBeenCalledTimes(2)
  expect(prompts).toHaveLength(1)
}, 24000)

it('allows pausing a second bot while the last slot is occupied and wakes it after resume', async () => {
  await start(true, 1)
  const firstBot: Bot = await (await post('bots', { ...bot(), projects: [first] })).json()
  const other: Bot = await (await post('bots', { ...bot(), name: 'Other', projects: [second] })).json()
  const firstCard: BoardCard = await (await post('board/cards', { ...input(first), bot_id: firstBot.id })).json()
  const waiting: BoardCard = await (await post('board/cards', { ...input(second), bot_id: other.id })).json()
  expect(waiting).toMatchObject({ status: 'todo', task_id: null })
  const paused: Bot = await (await post('bots/' + other.id, { ...bot(), projects: [second], version: other.version, enabled: false })).json()
  await waitForCard(firstCard.id, 'in_review')
  expect((await get()).cards[1]).toMatchObject({ status: 'todo', task_id: null })
  expect(prompts).toHaveLength(1)
  await post('bots/' + other.id, { ...bot(), projects: [second], version: paused.version, auto_review: true })
  await waitForCard(waiting.id, 'done')
  expect(prompts).toHaveLength(2)
}, 30000)

it('recovers completed, interrupted and pending work without replaying an interrupted operation', async () => {
  const db = createBlackboard(join(root, '.runtime/blackboard.sqlite'))
  const worker = db.kanban.createBot(bot())
  function seed(status: 'running' | 'completed' | 'queued', reviewing = false) {
    const draft = db.kanban.createCard(input(first))
    const task = db.tasks.create({ title: draft.title, goal_md: draft.goal_md, created_by: 'fixture', status,
      repo_path: first, playbook_id: 'board-' + draft.id, current_stage: 'implement' })
    return db.kanban.updateCard(draft.id, draft.version, { status: reviewing ? 'reviewing' : 'in_progress',
      bot_id: worker.id, task_id: task.id })!
  }
  const submitted = seed('completed')
  const reviewing = seed('completed', true)
  const failed = seed('running')
  const waiting = seed('queued')
  const another = db.kanban.createBot({ ...bot(), name: 'Disabled', enabled: false })
  const suspended = seed('queued')
  db.kanban.updateCard(suspended.id, suspended.version, { bot_id: another.id })
  db.close()
  await start()
  expect((await waitForCard(submitted.id, 'in_review')).note).toContain('施工')
  expect((await waitForCard(reviewing.id, 'in_review')).note).toContain('中断')
  await waitForCard(failed.id, 'blocked')
  expect((await waitForCard(waiting.id, 'in_review')).task_id).toBe(waiting.task_id)
  await waitForCard(suspended.id, 'todo')
  expect(prompts).toHaveLength(1)
  expect(reviewer).not.toHaveBeenCalled()
}, 30000)

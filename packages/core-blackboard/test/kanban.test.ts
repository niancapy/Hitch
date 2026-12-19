import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BoardCardInput, BotInput } from '@hitch/shared'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createBlackboard, type Blackboard } from '../src/index.js'

let root: string, path: string, board: Blackboard, botInput: BotInput, cardInput: BoardCardInput
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hitch-kanban-'))
  path = join(root, 'board.sqlite')
  board = createBlackboard(path)
  botInput = { name: 'Builder', role_id: 'coder', projects: [root, join(root, 'other project')],
    instructions: 'Run tests', enabled: true, auto_review: false }
  cardInput = { title: 'Task', goal_md: 'Implement', repo_path: root, bot_id: null, status: 'todo' }
})
afterEach(() => {
  vi.restoreAllMocks()
  board.close()
  rmSync(root, { recursive: true, force: true })
})

it('persists multiple projects and boolean flags and rejects stale bot edits', () => {
  const repo = board.kanban
  const bot = repo.createBot(botInput)
  expect(bot).toMatchObject({ ...botInput, version: 1 })
  expect(repo.bot(bot.id)).toEqual(bot)
  const edit = { ...botInput, name: 'Updated', projects: [root], enabled: false, auto_review: true }
  const saved = repo.updateBot(bot.id, bot.version, edit)
  expect(saved).toEqual({ ...edit, id: bot.id, version: 2 })
  expect(repo.updateBot(bot.id, bot.version, botInput)).toBeUndefined()
  expect(repo.bot('missing')).toBeUndefined()
  expect(() => repo.createBot({ ...botInput, projects: [root, root] })).toThrow()
  board.close()
  board = createBlackboard(path)
  expect(board.kanban.bots()).toEqual([saved])
})

it('orders cards by creation time and id, preserving fields on partial edits and clearing assignments', () => {
  const repo = board.kanban
  const bot = repo.createBot(botInput)
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
  const first = repo.createCard({ ...cardInput, status: 'backlog', bot_id: bot.id })
  const second = repo.createCard(cardInput)
  expect(second).toMatchObject({ ...cardInput, version: 1, task_id: null, note: '', created_at: 1000, updated_at: 1000 })
  clock.mockReturnValue(2000)
  const third = repo.createCard(cardInput)
  const updated = repo.updateCard(first.id, first.version, { status: 'todo', bot_id: null, note: 'Auto assign' })
  expect(updated).toEqual({ ...first, status: 'todo', bot_id: null, note: 'Auto assign', version: 2, updated_at: 2000 })
  expect(repo.cards()).toEqual([updated, second, third])
  expect(repo.card('missing')).toBeUndefined()
  const illegal = { status: 'blocked' as const, repo_path: join(root, 'other project') }
  expect(() => repo.updateCard(first.id, 2, illegal)).toThrow()
  expect(repo.card(first.id)).toEqual(updated)
})

it('commits a claim and timeline entry together and rejects a second connection with the old version', () => {
  const { kanban, tasks, events } = board
  const bot = kanban.createBot(botInput)
  const card = kanban.createCard(cardInput)
  const other = createBlackboard(path)
  try {
    const pending = other.kanban.card(card.id)!
    const claim = kanban.transaction(() => {
      const task = tasks.create({ title: card.title, goal_md: card.goal_md, created_by: bot.id, repo_path: card.repo_path })
      const claimed = kanban.updateCard(card.id, card.version, { status: 'in_progress', bot_id: bot.id, task_id: task.id })!
      const event = events.append({ task_id: task.id, event_type: 'board_changed',
        payload_json: JSON.stringify({ card_id: claimed.id, status: claimed.status, note: claimed.note }) })
      expect(other.kanban.card(card.id)).toEqual(pending)
      expect(other.tasks.list()).toEqual([])
      return { task, claimed, event }
    })
    expect(other.kanban.updateCard(pending.id, pending.version, { status: 'blocked' })).toBeUndefined()
    expect(other.kanban.card(card.id)).toEqual(claim.claimed)
    expect(claim.claimed).toMatchObject({ version: 2, status: 'in_progress', bot_id: bot.id, task_id: claim.task.id })
    expect(other.tasks.list()).toEqual([claim.task])
    events.append({ task_id: claim.task.id, event_type: 'stage_signal', payload_json: '{}' })
    expect(other.events.taskTimeline(claim.task.id)).toEqual([claim.event])
    const another = kanban.createCard(cardInput)
    expect(() => kanban.updateCard(another.id, 1, { task_id: claim.task.id })).toThrow(/UNIQUE/)
    expect(kanban.updateCard(card.id, 2, { status: 'in_review' })).toMatchObject({ task_id: claim.task.id, bot_id: bot.id })
  } finally { other.close() }
})

it('locks before the first write and rolls back related tasks, cards and events on failure', () => {
  const { kanban, tasks, events } = board
  const card = kanban.createCard(cardInput)
  const other = new Database(path, { timeout: 0 })
  try {
    expect(() => kanban.transaction(() => {
      expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked/)
      const task = tasks.create({ title: card.title, goal_md: card.goal_md, created_by: 'bot' })
      kanban.updateCard(card.id, card.version, { task_id: task.id, status: 'in_progress' })
      events.append({ task_id: task.id, event_type: 'board_changed', payload_json: '{}' })
      throw new Error('Claim failed')
    })).toThrow('Claim failed')
  } finally { other.close() }
  expect(tasks.list()).toEqual([])
  expect(kanban.card(card.id)).toEqual(card)
  expect(events.listAfterSeq({ afterSeq: 0 })).toEqual([])
  expect(() => kanban.updateCard(card.id, card.version, { task_id: 'missing' })).toThrow(/FOREIGN KEY/)
})

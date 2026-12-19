import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { createBlackboard } from '../src/index.js'

const root = mkdtempSync(join(tmpdir(), 'chat-db-'))
afterEach(() => rmSync(root, { recursive: true, force: true }))
it('upgrades v1 without losing data, orders attention and persists queues', () => {
  const path = join(root, 'board.sqlite')
  const db = new Database(path)
  db.exec(readFileSync(new URL('../src/migrations/001_init.sql', import.meta.url), 'utf8'))
  db.exec('CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY); INSERT INTO schema_migrations VALUES(1)')
  db.close()
  const board = createBlackboard(path)
  const repo = board.chatSessions
  try {
    for (const state of ['idle', 'blocked', 'done', 'working'] as const) {
      repo.create({ title: state, id: state, cwd: root, driver: 'pi', attention_state: state, unread_count: 1 })
    }
    expect(repo.list().map(item => item.id)).toEqual(['blocked', 'working', 'done', 'idle'])
    expect(repo.markRead('done')).toMatchObject({ unread_count: 0, attention_state: 'idle' })
    repo.enqueuePrompt('blocked', 'later')
    repo.enqueuePrompt('blocked', 'now', true)
    repo.resetActive()
    expect(repo.shiftQueuedPrompt('blocked')?.text).toBe('now')
    expect(repo.getById('blocked')?.attention_state).toBe('idle')
    repo.appendMessage({ session_id: 'idle', content_md: 'hi', role: 'user' })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    try {
      for (const content_md of ['a', 'b', 'c', 'd']) repo.appendMessage({ session_id: 'working', content_md, role: 'user' })
    } finally { clock.mockRestore() }
    const recent = repo.listMessages('working', { limit: 2 })
    const older = repo.listMessages('working', { limit: 2, before: recent[0]!.id })
    expect([...older, ...recent]).toEqual(repo.listMessages('working'))
    expect(() => repo.listMessages('idle', { before: recent[0]!.id })).toThrow('Invalid session message cursor')
    repo.delete('idle')
    expect(repo.listMessages('idle')).toEqual([])
  } finally { board.close() }
})

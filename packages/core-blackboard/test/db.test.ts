import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Database from 'better-sqlite3'
import { openDatabase } from '../src/db.js'
import { createBlackboard } from '../src/index.js'

let root: string
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'hitch-db-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))
it('creates nested storage and reopens the migrated WAL database', () => {
  const path = join(root, 'nested', 'board.sqlite')
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = openDatabase(path)
    try {
      expect(['journal_mode', 'foreign_keys', 'busy_timeout'].map(p => db.pragma(p, { simple: true })))
        .toEqual(['wal', 1, 5000])
      expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').pluck().all()).toEqual([1, 2, 3, 4])
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'idx_%' ORDER BY name").pluck().all())
        .toEqual(['idx_approvals_pending', 'idx_artifacts_task', 'idx_chat_messages_session', 'idx_chat_sessions_attention',
          'idx_events_remote_job', 'idx_events_remote_seq', 'idx_events_stage_signal', 'idx_events_task_seq', 'idx_tasks_status'])
    } finally { db.close() }
  }
})

it('upgrades a v3 database without rewriting existing tasks or creating duplicate cards', () => {
  const path = join(root, 'board.sqlite')
  const old = new Database(path)
  try {
    for (const name of ['001_init', '002_chat_sessions', '003_remote_events']) {
      old.exec(readFileSync(new URL(`../src/migrations/${name}.sql`, import.meta.url), 'utf8'))
    }
    old.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY);
      INSERT INTO schema_migrations VALUES (1), (2), (3);
      INSERT INTO tasks(id, title, goal_md, status, created_by, created_at, updated_at)
        VALUES ('legacy', 'Previous task', 'Goal', 'completed', 'api', 10, 20)`)
  } finally { old.close() }
  const board = createBlackboard(path)
  try {
    expect(board.tasks.list()).toMatchObject([{ id: 'legacy', status: 'completed', created_at: 10, updated_at: 20 }])
    expect(board.kanban.cards()).toEqual([])
    expect(board.kanban.bots()).toEqual([])
  } finally { board.close() }
})

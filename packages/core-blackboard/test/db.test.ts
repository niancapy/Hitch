import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../src/db.js'

const root = mkdtempSync(join(tmpdir(), 'hitch-db-'))
afterEach(() => rmSync(root, { recursive: true, force: true }))
it('creates nested storage and reopens the migrated WAL database', () => {
  const path = join(root, 'nested', 'board.sqlite')
  for (let attempt = 0; attempt < 2; attempt++) {
    const db = openDatabase(path)
    try {
      expect(['journal_mode', 'foreign_keys', 'busy_timeout'].map(p => db.pragma(p, { simple: true })))
        .toEqual(['wal', 1, 5000])
      expect(db.prepare('SELECT version FROM schema_migrations').all()).toEqual([{ version: 1 }, { version: 2 }, { version: 3 }])
      expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'idx_%' ORDER BY name").pluck().all())
        .toEqual(['idx_approvals_pending', 'idx_artifacts_task', 'idx_chat_messages_session', 'idx_chat_sessions_attention',
          'idx_events_remote_job', 'idx_events_remote_seq', 'idx_events_task_seq', 'idx_tasks_status'])
    } finally { db.close() }
  }
})

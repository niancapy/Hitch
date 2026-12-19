import Database from 'better-sqlite3'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'

export function openDatabase(path: string): Database.Database {
  mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { timeout: 5000 })
  try {
    db.pragma('journal_mode = WAL')
    db.pragma('foreign_keys = ON')
    db.transaction(() => {
      db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)')
      if (!db.prepare('SELECT version FROM schema_migrations WHERE version = 1').get()) {
        db.exec(readFileSync(new URL('./migrations/001_init.sql', import.meta.url), 'utf8'))
        db.exec('INSERT INTO schema_migrations VALUES (1)')
      }
      if (!db.prepare('SELECT version FROM schema_migrations WHERE version = 2').get()) {
        db.exec(readFileSync(new URL('./migrations/002_chat_sessions.sql', import.meta.url), 'utf8'))
        db.exec('INSERT INTO schema_migrations VALUES (2)')
      }
      if (!db.prepare('SELECT version FROM schema_migrations WHERE version = 3').get()) {
        db.exec(readFileSync(new URL('./migrations/003_remote_events.sql', import.meta.url), 'utf8'))
        db.exec('INSERT INTO schema_migrations VALUES (3)')
      }
      if (!db.prepare('SELECT version FROM schema_migrations WHERE version = 4').get()) {
        db.exec(readFileSync(new URL('./migrations/004_kanban.sql', import.meta.url), 'utf8'))
        db.exec('INSERT INTO schema_migrations VALUES (4)')
      }
    }).immediate()
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

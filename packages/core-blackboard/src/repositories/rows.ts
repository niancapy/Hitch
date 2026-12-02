import type Database from 'better-sqlite3'
import { z } from 'zod'

// Callers supply rows parsed by strict shared schemas, including column names.
export function insert(db: Database.Database, table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row)
  db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(k => '@' + k).join(', ')})`).run(row)
}

export function byId(db: Database.Database, table: string, id: string) {
  return db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(z.string().parse(id))
}

import { EventRecordSchema } from '@hitch/shared'
import type Database from 'better-sqlite3'
import { z } from 'zod'

const input = EventRecordSchema.omit({ seq: true, created_at: true }).partial({ task_id: true, run_id: true })
const cursor = z.strictObject({ afterSeq: z.int().nonnegative(), taskId: z.string().optional(), limit: z.int().positive().default(200) })

export class EventRepo {
  constructor(private db: Database.Database) {}
  append(data: z.input<typeof input>) {
    return EventRecordSchema.parse(this.db.prepare(`INSERT INTO events (task_id, run_id, event_type, payload_json, created_at)
      VALUES (@task_id, @run_id, @event_type, @payload_json, @created_at) RETURNING *`)
      .get({ task_id: null, run_id: null, ...input.parse(data), created_at: Date.now() }))
  }
  listAfterSeq(data: z.input<typeof cursor>) {
    const { afterSeq, taskId, limit } = cursor.parse(data)
    return EventRecordSchema.array().parse(this.db.prepare(`SELECT * FROM events WHERE seq > ?
      ${taskId === undefined ? '' : 'AND task_id = ?'} ORDER BY seq LIMIT ?`)
      .all(afterSeq, ...(taskId === undefined ? [] : [taskId]), limit))
  }
}

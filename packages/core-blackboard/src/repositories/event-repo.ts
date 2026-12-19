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
  taskTimeline(taskId: string) {
    return EventRecordSchema.array().parse(this.db.prepare(`SELECT * FROM events WHERE task_id = ?
      AND event_type IN ('stage_transition', 'approval_requested', 'approval_decided', 'dispatch_error', 'board_changed')
      ORDER BY seq`).all(taskId))
  }
  stageSummary(runId: string): string | undefined {
    const summary = this.db.prepare(`SELECT CASE
      WHEN NOT json_valid(payload_json) THEN NULL
      WHEN json_type(payload_json, '$.summary') = 'text' THEN json_extract(payload_json, '$.summary')
      END FROM events WHERE run_id = ? AND event_type = 'stage_signal' ORDER BY seq DESC LIMIT 1`).pluck().get(runId)
    return typeof summary === 'string' ? summary : undefined
  }
  remoteHistory(afterSeq: number) {
    return EventRecordSchema.array().parse(this.db.prepare(`SELECT * FROM events WHERE seq > ?
      AND event_type IN ('remote_queued', 'remote_claimed', 'remote_completed') ORDER BY seq LIMIT 200`).all(afterSeq))
  }
  remoteCompletion(jobId: string) {
    // Older completions only identify the job through the preceding queue event.
    return EventRecordSchema.optional().parse(this.db.prepare(`SELECT done.* FROM events queued
      JOIN events done ON done.task_id = queued.task_id AND done.seq > queued.seq
      WHERE queued.event_type = 'remote_queued' AND json_valid(queued.payload_json)
        AND json_extract(queued.payload_json, '$.jobId') = ? AND done.event_type = 'remote_completed'
      ORDER BY done.seq LIMIT 1`).get(jobId))
  }
  listAfterSeq(data: z.input<typeof cursor>) {
    const { afterSeq, taskId, limit } = cursor.parse(data)
    return EventRecordSchema.array().parse(this.db.prepare(`SELECT * FROM events WHERE seq > ?
      ${taskId === undefined ? '' : 'AND task_id = ?'} ORDER BY seq LIMIT ?`)
      .all(afterSeq, ...(taskId === undefined ? [] : [taskId]), limit))
  }
}

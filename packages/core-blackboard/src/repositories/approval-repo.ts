import { ApprovalSchema, ApprovalStatusSchema, generateId } from '@hitch/shared'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { byId, insert } from './rows.js'

const input = ApprovalSchema.pick({ task_id: true, run_id: true, source: true, action_summary: true, payload_json: true })
  .partial({ run_id: true })
const decision = ApprovalSchema.pick({ decision_note: true, decided_via: true }).partial()
  .extend({ status: ApprovalStatusSchema.exclude(['pending']) })

const filters = z.strictObject({ since: z.int().nonnegative().optional(), status: ApprovalStatusSchema.optional(), limit: z.int().nonnegative().optional() })

export class ApprovalRepo {
  constructor(private db: Database.Database) {}
  createPending(data: z.input<typeof input>) {
    const row = ApprovalSchema.parse({ run_id: null, ...input.parse(data), id: generateId(),
      status: 'pending', created_at: Date.now(), decided_at: null, decision_note: null, decided_via: null })
    insert(this.db, 'approvals', row)
    return row
  }
  listPending() {
    return ApprovalSchema.array().parse(this.db.prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at, id").all())
  }
  list(data: z.input<typeof filters> = {}) {
    const filter = filters.parse(data)
    const status = (filter.status) ?? null
    const rows = this.db.prepare(`SELECT * FROM approvals WHERE COALESCE(decided_at, created_at) >= ? AND (? IS NULL OR status = ?)
      ORDER BY COALESCE(decided_at, created_at) DESC, id DESC LIMIT ?`).all(filter.since ?? 0, status, status, filter.limit ?? -1)
    return ApprovalSchema.array().parse(rows)
  }
  getById(id: string) { return ApprovalSchema.optional().parse(byId(this.db, 'approvals', id)) }
  decide(id: string, data: z.input<typeof decision>) {
    const row = this.db.prepare(`UPDATE approvals SET status = @status, decision_note = @decision_note,
      decided_via = @decided_via, decided_at = @decided_at WHERE id = @id AND status = 'pending' RETURNING *`)
      .get({ decision_note: null, decided_via: null, ...decision.parse(data), id: z.string().parse(id), decided_at: Date.now() })
    if (!row) throw new Error('Pending approval not found')
    return ApprovalSchema.parse(row)
  }
}

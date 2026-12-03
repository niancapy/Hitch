import { RunSchema, RunStatusSchema, generateId } from '@hitch/shared'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { byId, insert } from './rows.js'

const input = RunSchema.pick({ task_id: true, role_id: true, node_id: true, driver_type: true,
  cli_preset: true, compiled_config_hash: true, external_session_id: true })
  .partial({ cli_preset: true, external_session_id: true })
const finish = RunSchema.pick({ status: true, usage_json: true, cost_usd: true, error_summary: true })
  .partial({ usage_json: true, cost_usd: true, error_summary: true })
  .extend({ status: RunStatusSchema.extract(['succeeded', 'failed', 'aborted']) })

const patch = RunSchema.pick({ external_session_id: true })
  .extend({ status: RunStatusSchema.extract(['running', 'paused']) }).partial().refine(value => Object.values(value).some(v => v !== undefined), 'Empty patch')

const filters = z.strictObject({ since: z.int().nonnegative().optional(), statuses: RunStatusSchema.array().optional(), limit: z.int().nonnegative().optional() })

export class RunRepo {
  constructor(private db: Database.Database) {}
  start(data: z.input<typeof input>) {
    const row = RunSchema.parse({ cli_preset: null, external_session_id: null, ...input.parse(data),
      id: generateId(), status: 'running', started_at: Date.now(), ended_at: null,
      cost_usd: 0, usage_json: null, error_summary: null })
    insert(this.db, 'runs', row)
    return row
  }
  finish(id: string, data: z.input<typeof finish>) {
    const row = this.db.prepare(`UPDATE runs SET status = @status, ended_at = @ended_at,
      usage_json = @usage_json, cost_usd = @cost_usd, error_summary = @error_summary WHERE id = @id RETURNING *`)
      .get({ usage_json: null, cost_usd: 0, error_summary: null, ...finish.parse(data),
        id: z.string().parse(id), ended_at: Date.now() })
    if (!row) throw new Error('Run not found')
    return RunSchema.parse(row)
  }
  update(id: string, data: z.input<typeof patch>) {
    const values = Object.fromEntries(Object.entries(patch.parse(data)).filter(([, value]) => value !== undefined))
    const assignments = Object.keys(values).map(key => key + ' = @' + key)
    const row = this.db.prepare(`UPDATE runs SET ${assignments.join(', ')} WHERE id = @id AND ended_at IS NULL RETURNING *`)
      .get({ ...values, id: z.string().parse(id) })
    if (!row) throw new Error('Run not found or already ended')
    return RunSchema.parse(row)
  }
  list(data: z.input<typeof filters> = {}) {
    const filter = filters.parse(data)
    const status = (filter.statuses && JSON.stringify(filter.statuses)) ?? null
    const rows = this.db.prepare(`SELECT * FROM runs WHERE started_at >= ? AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))
      ORDER BY started_at DESC, id DESC LIMIT ?`).all(filter.since ?? 0, status, status, filter.limit ?? -1)
    return RunSchema.array().parse(rows)
  }
  getById(id: string) { return RunSchema.optional().parse(byId(this.db, 'runs', id)) }
  listByTask(id: string) {
    return RunSchema.array().parse(this.db.prepare('SELECT * FROM runs WHERE task_id = ? ORDER BY started_at, id').all(z.string().parse(id)))
  }
}

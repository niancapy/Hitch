import { TaskSchema, TaskStatusSchema, generateId, type TaskStatus } from '@hitch/shared'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { byId, insert } from './rows.js'

const input = TaskSchema.omit({ id: true, created_at: true, updated_at: true }).partial({
  parent_task_id: true, playbook_id: true, assigned_role_id: true, repo_path: true,
  worktree_path: true, branch_name: true, current_stage: true, status: true,
})

export class TaskRepo {
  constructor(private db: Database.Database) {}
  create(data: z.input<typeof input>) {
    const now = Date.now()
    const row = TaskSchema.parse({
      parent_task_id: null, playbook_id: null, assigned_role_id: null, repo_path: null,
      worktree_path: null, branch_name: null, current_stage: 'init', status: 'queued',
      ...input.parse(data), id: generateId(), created_at: now, updated_at: now,
    })
    insert(this.db, 'tasks', row)
    return row
  }
  getById(id: string) { return TaskSchema.optional().parse(byId(this.db, 'tasks', id)) }
  list() { return TaskSchema.array().parse(this.db.prepare('SELECT * FROM tasks ORDER BY created_at, id').all()) }
  updateStatus(id: string, status: TaskStatus) {
    const row = this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ? RETURNING *')
      .get(TaskStatusSchema.parse(status), Date.now(), z.string().parse(id))
    if (!row) throw new Error('Task not found')
    return TaskSchema.parse(row)
  }
}

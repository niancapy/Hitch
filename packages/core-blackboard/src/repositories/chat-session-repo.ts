import { ChatSessionSchema, ChatMessageSchema, generateId, QueuedPromptSchema, type QueuedPrompt } from '@hitch/shared'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { byId, insert } from './rows.js'

const row = ChatSessionSchema.extend({ archived: z.literal([0, 1]).transform(Boolean) })
const patch = ChatSessionSchema.omit({ id: true, created_at: true, updated_at: true }).partial()
const order = `CASE attention_state WHEN 'blocked' THEN 0 WHEN 'working' THEN 1 WHEN 'done' THEN 2 ELSE 3 END`

export class ChatSessionRepo {
  constructor(private db: Database.Database) {}
  eventCursor() {
    return this.db.prepare('SELECT coalesce(max(seq), 0) FROM events').pluck().get() as number
  }
  resetActive() {
    this.db.prepare("UPDATE chat_sessions SET attention_state='idle' WHERE attention_state IN ('working','blocked')").run()
  }
  create(input: Omit<z.input<typeof ChatSessionSchema>, 'created_at' | 'updated_at' | 'id'> & { id?: string }) {
    const now = Date.now()
    const session = ChatSessionSchema.parse({ id: generateId(), ...input, created_at: now, updated_at: now })
    insert(this.db, 'chat_sessions', { ...session, archived: Number(session.archived) })
    return session
  }
  getById(id: string) { return row.optional().parse(byId(this.db, 'chat_sessions', id)) }
  list({ includeArchived = false } = {}) {
    return row.array().parse(this.db.prepare(`SELECT * FROM chat_sessions WHERE archived=0 OR ? ORDER BY ${order}, updated_at DESC, id DESC`).all(Number(includeArchived)))
  }
  update(id: string, input: z.input<typeof patch>) {
    const fields = Object.keys(input)
    const values = patch.parse(input)
    const data = Object.fromEntries(fields.filter(key => Object.hasOwn(values, key)).map(key => {
      const value = values[key as keyof typeof values]
      return [key, key === 'archived' ? Number(value) : value]
    }))
    const updates = [...Object.keys(data).map(key => `${key} = @${key}`), 'updated_at = @updated_at']
    return row.parse(this.db.prepare(`UPDATE chat_sessions SET ${updates.join(', ')} WHERE id = @id RETURNING *`)
      .get({ ...data, id, updated_at: Date.now() }))
  }
  markRead(id: string) {
    return row.parse(this.db.prepare(`UPDATE chat_sessions SET unread_count=0, last_read_at=?,
      attention_state=CASE WHEN attention_state='done' THEN 'idle' ELSE attention_state END WHERE id=? RETURNING *`).get(Date.now(), id))
  }
  queue(id: string) {
    const session = this.getById(id)
    if (!session) throw new Error('Unknown session')
    return QueuedPromptSchema.array().parse(JSON.parse(session.queued_prompts_json))
  }
  enqueuePrompt(id: string, text: string, first = false) {
    return this.db.transaction(() => {
      const queue = this.queue(id)
      const item = QueuedPromptSchema.parse({ id: generateId(), text, created_at: Date.now() })
      if (first) queue.unshift(item)
      else queue.push(item)
      this.update(id, { queued_prompts_json: JSON.stringify(queue) })
      return first ? 1 : queue.length
    }).immediate()
  }
  shiftQueuedPrompt(id: string): QueuedPrompt | undefined {
    return this.db.transaction(() => {
      const queue = this.queue(id)
      const item = queue.shift()
      if (item) this.update(id, { queued_prompts_json: JSON.stringify(queue) })
      return item
    }).immediate()
  }
  clearQueue(id: string, promptId?: string) {
    return this.update(id, { queued_prompts_json: promptId ? JSON.stringify(this.queue(id).filter(item => item.id !== promptId)) : '[]' })
  }
  delete(id: string) { return this.db.prepare('DELETE FROM chat_sessions WHERE id=?').run(id).changes > 0 }
  appendMessage(input: Omit<z.input<typeof ChatMessageSchema>, 'id' | 'created_at'>) {
    const message = ChatMessageSchema.parse({ ...input, id: generateId(), created_at: Date.now() })
    insert(this.db, 'chat_messages', message)
    return message
  }
  listMessages(sessionId: string, { limit, before }: { limit?: number; before?: string } = {}) {
    const anchor = before === undefined ? undefined : this.db.prepare(
      'SELECT created_at FROM chat_messages WHERE session_id=? AND id=?').pluck().get(sessionId, before)
    if (before !== undefined && anchor === undefined) throw new Error('Invalid session message cursor')
    return ChatMessageSchema.array().parse(this.db.prepare(`SELECT * FROM chat_messages WHERE session_id=?
      ${before === undefined ? '' : 'AND (created_at, id) < (?, ?)'} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(sessionId, ...(before === undefined ? [] : [anchor, before]), limit === undefined ? -1 : z.int().positive().parse(limit))).reverse()
  }
}

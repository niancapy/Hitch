import {
  BoardCardInputSchema, BoardCardSchema, BotInputSchema, BotSchema, generateId,
  type BoardCard, type BoardCardInput, type Bot, type BotInput,
} from '@hitch/shared'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { byId, insert } from './rows.js'

const flag = z.literal([0, 1]).transform(Boolean)
const botRow = BotSchema.extend({
  projects: z.string().transform(value => BotSchema.shape.projects.parse(JSON.parse(value))),
  enabled: flag, auto_review: flag,
})
const cardPatch = BoardCardSchema.pick({ status: true, note: true, bot_id: true, task_id: true }).partial()

function botFields(bot: BotInput) {
  return { ...bot, projects: JSON.stringify(bot.projects), enabled: Number(bot.enabled), auto_review: Number(bot.auto_review) }
}

export class KanbanRepo {
  constructor(private db: Database.Database) {}

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn).immediate()
  }

  bots(): Bot[] {
    return botRow.array().parse(this.db.prepare('SELECT * FROM bots ORDER BY id').all())
  }

  bot(id: string): Bot | undefined {
    return botRow.optional().parse(byId(this.db, 'bots', id))
  }

  createBot(data: BotInput): Bot {
    const bot = BotInputSchema.parse(data)
    const id = generateId()
    insert(this.db, 'bots', { ...botFields(bot), id, version: 1 })
    return { ...bot, id, version: 1 }
  }

  updateBot(id: string, version: number, data: BotInput): Bot | undefined {
    const fields = botFields(BotInputSchema.parse(data))
    const row = this.db.prepare(`UPDATE bots SET name = @name, role_id = @role_id, projects = @projects,
      instructions = @instructions, enabled = @enabled, auto_review = @auto_review, version = version + 1
      WHERE id = @id AND version = @version RETURNING *`).get({ ...fields, id, version })
    return botRow.optional().parse(row)
  }

  cards(): BoardCard[] {
    return BoardCardSchema.array().parse(this.db.prepare('SELECT * FROM board_cards ORDER BY created_at, id').all())
  }

  card(id: string): BoardCard | undefined {
    return BoardCardSchema.optional().parse(byId(this.db, 'board_cards', id))
  }

  createCard(data: BoardCardInput): BoardCard {
    const now = Date.now()
    const card = { ...BoardCardInputSchema.parse(data), id: generateId(), version: 1,
      task_id: null, note: '', created_at: now, updated_at: now }
    insert(this.db, 'board_cards', card)
    return card
  }

  updateCard(id: string, version: number, patch: Partial<Pick<BoardCard, 'status' | 'note' | 'bot_id' | 'task_id'>>): BoardCard | undefined {
    const fields = Object.entries(cardPatch.parse(patch)).filter(([, value]) => value !== undefined)
    if (!fields.length) throw new Error('Empty patch')
    const assignments = fields.map(([key]) => key + ' = @' + key)
    const row = this.db.prepare(`UPDATE board_cards SET ${assignments.join(', ')}, updated_at = @now, version = version + 1
      WHERE id = @id AND version = @version RETURNING *`).get({ ...Object.fromEntries(fields), now: Date.now(), id, version })
    return BoardCardSchema.optional().parse(row)
  }
}

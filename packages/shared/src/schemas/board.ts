import { z } from 'zod'

const text = z.string().trim().min(1)
const project = z.string().regex(/^(?:\/|[a-z]:[\\/]|\\\\)/i).refine(value => !value.includes('\0'))
const version = z.int().positive()

export const BotInputSchema = z.strictObject({
  name: text, role_id: text,
  projects: project.array().min(1).refine(paths => new Set(paths).size === paths.length, 'Duplicate project'),
  instructions: z.string(), enabled: z.boolean(), auto_review: z.boolean(),
})
export const BotSchema = BotInputSchema.extend({ id: text, version })
export type BotInput = z.infer<typeof BotInputSchema>
export type Bot = z.infer<typeof BotSchema>

export const BoardStatusSchema = z.enum([
  'backlog', 'todo', 'in_progress', 'in_review', 'reviewing', 'changes_requested', 'done', 'blocked',
])
export const BoardCardInputSchema = z.strictObject({
  title: text, goal_md: text, repo_path: project, bot_id: text.nullable(), status: z.enum(['backlog', 'todo']),
})
export const BoardCardSchema = BoardCardInputSchema.extend({
  id: text, version, status: BoardStatusSchema, task_id: text.nullable(), note: z.string(),
  created_at: z.int().nonnegative(), updated_at: z.int().nonnegative(),
})
export const BoardDataSchema = z.strictObject({
  bots: BotSchema.array(), cards: BoardCardSchema.array(),
  roles: z.strictObject({ id: text, name: text }).array(), review_available: z.boolean(),
})
export type BoardStatus = z.infer<typeof BoardStatusSchema>
export type BoardCardInput = z.infer<typeof BoardCardInputSchema>
export type BoardCard = z.infer<typeof BoardCardSchema>
export type BoardData = z.infer<typeof BoardDataSchema>

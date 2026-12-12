import { z } from 'zod'
import { CliPresetSchema } from './assets.js'

const text = z.string().regex(/\S/)
const time = z.int().nonnegative()
export const SessionAttentionStateSchema = z.enum(['blocked', 'working', 'done', 'idle'])
export type SessionAttentionState = z.infer<typeof SessionAttentionStateSchema>
export const PromptDeliveryModeSchema = z.enum(['queue', 'steer'])
export type PromptDeliveryMode = z.infer<typeof PromptDeliveryModeSchema>
export const QueuedPromptSchema = z.strictObject({ id: text, text, created_at: time })
export type QueuedPrompt = z.infer<typeof QueuedPromptSchema>
export const ChatSessionSchema = z.strictObject({
  id: text, title: text, role_id: text.default('main'), node_id: text.default('local'),
  driver: z.enum(['pi', 'acp']), cli_preset: CliPresetSchema.nullable().default(null),
  cwd: text.regex(/^(?:\/|[a-z]:[\\/]|\\\\)/i), external_session_id: text.nullable().default(null),
  model_id: text.nullable().default(null), mode_id: text.nullable().default(null),
  attention_state: SessionAttentionStateSchema.default('idle'), unread_count: time.default(0),
  queued_prompts_json: z.string().refine(value => {
    try { return QueuedPromptSchema.array().safeParse(JSON.parse(value)).success } catch { return false }
  }).default('[]'),
  promoted_task_id: text.nullable().default(null), archived: z.boolean().default(false),
  last_read_at: time.nullable().default(null), created_at: time, updated_at: time,
})
export type ChatSession = z.infer<typeof ChatSessionSchema>
export const ChatMessageSchema = z.strictObject({ id: text, session_id: text, role: z.enum(['user', 'assistant']),
  content_md: z.string(), blocks_json: z.string().refine(value => {
    try { JSON.parse(value); return true } catch { return false }
  }).nullable().default(null), created_at: time })
export type ChatMessage = z.infer<typeof ChatMessageSchema>

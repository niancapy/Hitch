import { expect, it } from 'vitest'
import { ChatSessionSchema, PromptDeliveryModeSchema } from '../src/index.js'

it('defaults local chat and rejects invalid queues, paths and delivery modes', () => {
  const session = ChatSessionSchema.parse({ id: 'one', title: 'One', cwd: '/repo', driver: 'pi', created_at: 1, updated_at: 1 })
  expect(session).toMatchObject({ attention_state: 'idle', role_id: 'main', node_id: 'local', unread_count: 0 })
  for (const changes of [{ cwd: '.' }, { queued_prompts_json: '[{}]' }, { unread_count: -1 }]) {
    expect(ChatSessionSchema.safeParse({ ...session, ...changes }).success).toBe(false)
  }
  expect(PromptDeliveryModeSchema.safeParse('interrupt').success).toBe(false)
})

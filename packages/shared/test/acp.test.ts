import { expect, expectTypeOf, it } from 'vitest'
import { AcpAgentCapabilitiesSchema, AcpSessionModelStateSchema, AcpSessionModeStateSchema,
  AcpSessionUpdateSchema, isAcpSessionUpdate } from '../src/index.js'

it('validates ACP capability flags and model/mode descriptors', () => {
  expect(AcpAgentCapabilitiesSchema.parse({ loadSession: true, extra: 1 })).toEqual({ loadSession: true, extra: 1 })
  expect(AcpAgentCapabilitiesSchema.safeParse({ loadSession: 1 }).success).toBe(false)
  const models = { currentModelId: 'm', availableModels: [{ modelId: 'm', name: 'Model' }] }
  const modes = { currentModeId: 'a', availableModes: [{ id: 'a', name: 'Ask' }] }
  expect(AcpSessionModelStateSchema.parse(models)).toEqual(models)
  expect(AcpSessionModeStateSchema.parse(modes)).toEqual(modes)
  expect(AcpSessionModelStateSchema.safeParse({ ...models, availableModels: modes.availableModes }).success).toBe(false)
  expect(AcpSessionModeStateSchema.safeParse({ ...modes, currentModeId: ' ' }).success).toBe(false)
})

it('narrows known updates without admitting malformed frames through the extension fallback', () => {
  const usage = AcpSessionUpdateSchema.parse({ sessionUpdate: 'usage_update', used: 2, size: 5 })
  expect(isAcpSessionUpdate(usage, 'usage_update')).toBe(true)
  if (isAcpSessionUpdate(usage, 'usage_update')) expectTypeOf(usage.used).toEqualTypeOf<number>()
  expect(isAcpSessionUpdate(usage, 'plan')).toBe(false)
  for (const sessionUpdate of ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan', 'usage_update']) {
    expect(AcpSessionUpdateSchema.safeParse({ sessionUpdate }).success).toBe(false)
  }
  const extension = { sessionUpdate: 'future_update', data: { value: true } }
  expect(AcpSessionUpdateSchema.parse(extension)).toEqual(extension)
})

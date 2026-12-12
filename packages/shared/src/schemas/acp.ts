import { z } from 'zod'

const string = z.string()
const identifier = string.regex(/\S/)
const descriptor = { name: identifier, description: string.nullish() }
export const AcpAgentCapabilitiesSchema = z.looseObject({ loadSession: z.boolean().optional() })
export type AcpAgentCapabilities = z.infer<typeof AcpAgentCapabilitiesSchema>
export const AcpSessionModelStateSchema = z.looseObject({
  currentModelId: identifier,
  availableModels: z.array(z.looseObject({ modelId: identifier, ...descriptor })),
})
export type AcpSessionModelState = z.infer<typeof AcpSessionModelStateSchema>
export const AcpSessionModeStateSchema = z.looseObject({
  currentModeId: identifier,
  availableModes: z.array(z.looseObject({ id: identifier, ...descriptor })),
})
export type AcpSessionModeState = z.infer<typeof AcpSessionModeStateSchema>

const content = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('text'), text: string }),
  z.looseObject({ type: z.literal('image'), data: string, mimeType: string }),
  z.looseObject({ type: z.literal('audio'), data: string, mimeType: string }),
  z.looseObject({ type: z.literal('resource_link'), name: string, uri: string }),
  z.looseObject({ type: z.literal('resource'), resource: z.union([
    z.looseObject({ uri: string, text: string }), z.looseObject({ uri: string, blob: string }),
  ]) }),
])
const configFields = { id: string, name: string }
const choices = z.array(z.looseObject({ value: string, name: string }))
const configOption = z.discriminatedUnion('type', [
  z.looseObject({ ...configFields, type: z.literal('select'), currentValue: string,
    options: z.union([choices, z.array(z.looseObject({ group: string, name: string, options: choices }))]) }),
  z.looseObject({ ...configFields, type: z.literal('boolean'), currentValue: z.boolean() }),
])
const chunk = z.looseObject({ content })
const updates = {
  agent_message_chunk: chunk,
  agent_thought_chunk: chunk,
  user_message_chunk: chunk,
  tool_call: z.looseObject({ toolCallId: string, title: string }),
  tool_call_update: z.looseObject({ toolCallId: string }),
  plan: z.looseObject({ entries: z.array(z.looseObject({ content: string, priority: z.enum(['high', 'medium', 'low']),
    status: z.enum(['pending', 'in_progress', 'completed']) })) }),
  plan_removed: z.looseObject({ planId: string.min(1) }),
  available_commands_update: z.looseObject({ availableCommands: z.array(z.looseObject({ name: string, description: string })) }),
  current_mode_update: z.looseObject({ currentModeId: string }),
  config_option_update: z.looseObject({ configOptions: z.array(configOption) }),
  session_info_update: z.looseObject({}),
  usage_update: z.looseObject({ used: z.number(), size: z.number() }),
}
type UpdateKind = keyof typeof updates
export const AcpSessionUpdateSchema = z.looseObject({ sessionUpdate: string.min(1) }).superRefine((update, ctx) => {
  if (!Object.hasOwn(updates, update.sessionUpdate)) return
  const result = updates[update.sessionUpdate as UpdateKind].safeParse(update)
  if (!result.success) {
    for (const issue of result.error.issues) ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
  }
})
export type AcpSessionUpdate = z.infer<typeof AcpSessionUpdateSchema>
export function isAcpSessionUpdate<Kind extends UpdateKind>(update: AcpSessionUpdate, kind: Kind):
  update is AcpSessionUpdate & { sessionUpdate: Kind } & z.infer<(typeof updates)[Kind]> {
  return update.sessionUpdate === kind && updates[kind].safeParse(update).success
}

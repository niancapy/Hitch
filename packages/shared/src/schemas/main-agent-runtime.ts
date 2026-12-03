import { z } from 'zod'
import { CliPresetSchema } from './assets.js'
import { isSecretRef } from '../utils.js'

const text = z.string().trim().min(1)
export const ProviderApiSchema = z.enum(['openai-completions', 'anthropic-messages'])
export const ProviderConfigSchema = z.strictObject({
  provider: text.default('custom'),
  api: ProviderApiSchema,
  model: text,
  baseUrl: z.string().regex(/^https?:\/\/[^/\\\s?#]+(?:[/?#][^\s\\]*)?$/i).pipe(z.url({ protocol: /^https?$/ })),
  apiKey: text.refine(value => !value.startsWith('secret://') || isSecretRef(value),
    'Invalid secret reference').optional(),
  headers: z.record(text, z.string()).optional(),
  contextWindow: z.int().positive().optional(),
  maxTokens: z.int().positive().optional(),
  reasoning: z.boolean().optional(),
})
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>

export const ProviderSummarySchema = ProviderConfigSchema.pick({ api: true, model: true, provider: true })
  .extend({ hasApiKey: z.boolean() })
export function summarizeProvider({ api, model, provider, apiKey }: ProviderConfig) {
  return { api, model, provider, hasApiKey: apiKey !== undefined }
}

const acp = z.strictObject({
  driver: z.literal('acp'), cliPreset: CliPresetSchema, modelProfile: text.optional(),
  command: text.optional(), args: z.array(z.string()).optional(),
})
const pi = z.strictObject({ driver: z.literal('pi'), modelProfile: text.optional(), provider: ProviderConfigSchema.optional() })
export const MainAgentRuntimeSchema = z.discriminatedUnion('driver', [acp, pi])
export type MainAgentRuntime = z.infer<typeof MainAgentRuntimeSchema>
export const MainAgentRuntimeSwitchRequestSchema = MainAgentRuntimeSchema
export const MainAgentRuntimeResponseSchema = z.discriminatedUnion('driver', [
  acp.omit({ command: true, args: true }), pi.extend({ provider: ProviderSummarySchema.optional() }),
])

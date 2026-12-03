import { z } from 'zod'
import { CliPresetSchema } from './assets.js'
import { isSecretRef } from '../utils.js'

const text = z.string().trim().min(1)
export const ProviderApiSchema = z.enum(['openai-completions', 'anthropic-messages'])
export const ProviderConfigSchema = z.strictObject({
  provider: text.default('custom'),
  api: ProviderApiSchema,
  model: text,
  baseUrl: z.string().refine(value => {
    // URL accepts abbreviated HTTP URLs and normalizes some invalid input.
    if (!/^https?:\/\/[^/@?#\\\s]+(?:\/[^?#\\\s]*)?$/i.test(value) || !URL.canParse(value)) return false
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && !url.search && !url.hash
  }, 'Expected an HTTP(S) endpoint without userinfo, query or fragment'),
  apiKey: text.refine(value => !value.startsWith('secret://') || isSecretRef(value),
    'Invalid secret reference').optional(),
  headers: z.record(text, z.string()).optional(),
  contextWindow: z.int().positive().optional(),
  maxTokens: z.int().positive().optional(),
  reasoning: z.boolean().optional(),
})
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>

export const ProviderSummarySchema = ProviderConfigSchema.pick({ api: true, model: true, provider: true, baseUrl: true })
  .extend({ hasApiKey: z.boolean() })
export function summarizeProvider({ api, model, provider, baseUrl, apiKey }: ProviderConfig) {
  return ProviderSummarySchema.parse({ api, model, provider, baseUrl, hasApiKey: apiKey !== undefined })
}

const processString = z.string().refine(value => !value.includes('\0'), 'NUL is invalid in a process argument')
const acp = z.strictObject({
  driver: z.literal('acp'), cliPreset: CliPresetSchema, modelProfile: text.optional(),
  command: text.pipe(processString).optional(), args: z.array(processString).optional(),
})
const pi = z.strictObject({ driver: z.literal('pi'), modelProfile: text.optional(), provider: ProviderConfigSchema.optional() })
export const MainAgentRuntimeSchema = z.discriminatedUnion('driver', [acp, pi])
export type MainAgentRuntime = z.infer<typeof MainAgentRuntimeSchema>
export const MainAgentRuntimeSwitchRequestSchema = MainAgentRuntimeSchema
export const MainAgentRuntimeSummarySchema = z.discriminatedUnion('driver', [
  acp.omit({ command: true, args: true }), pi.extend({ provider: ProviderSummarySchema.optional() }),
])
export type MainAgentRuntimeSummary = z.infer<typeof MainAgentRuntimeSummarySchema>
export const MainAgentRuntimeResponseSchema = z.strictObject({
  available: z.boolean(),
  running: z.boolean(),
  runtime: MainAgentRuntimeSummarySchema.nullable(),
  compiledConfigHash: text.nullable().optional(),
  presets: z.array(CliPresetSchema),
  providerApis: z.array(ProviderApiSchema),
})
export type MainAgentRuntimeResponse = z.infer<typeof MainAgentRuntimeResponseSchema>

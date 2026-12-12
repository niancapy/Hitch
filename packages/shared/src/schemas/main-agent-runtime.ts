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
export const ACP_PRESET_PRIORITY = ['antigravity', 'codex', 'claude-code', 'gemini-cli', 'dsh'] as const satisfies readonly z.infer<typeof CliPresetSchema>[]
export const DetectedAcpModeSchema = z.enum(['acp', 'cli_fallback', 'unavailable'])
export type DetectedAcpMode = z.infer<typeof DetectedAcpModeSchema>
export const DetectedAcpPresetSchema = z.strictObject({
  preset: CliPresetSchema,
  mode: DetectedAcpModeSchema,
  available: z.boolean(),
  command: z.string().trim().min(1).refine(value => !value.includes('\0')),
  args: z.array(processString),
  resolvedPath: z.string().trim().min(1).nullable(),
  source: z.enum(['env_override', 'default', 'vault']), label: text.optional(),
  reason: z.string().trim().min(1).optional(),
}).superRefine((value, ctx) => {
  if (value.available !== (value.mode !== 'unavailable')) {
    ctx.addIssue({ code: 'custom', path: ['available'], message: 'available must match mode' })
  }
  if ((value.mode === 'unavailable') !== (value.resolvedPath === null)) {
    ctx.addIssue({ code: 'custom', path: ['resolvedPath'], message: 'resolvedPath must match mode availability' })
  }
})
export type DetectedAcpPreset = z.infer<typeof DetectedAcpPresetSchema>
const nodeCapabilities = {
  detectedPresets: DetectedAcpPresetSchema.array().optional(), herdrAvailable: z.boolean().optional(), platform: text.optional(),
  workload: z.strictObject({ activeRuns: z.int().nonnegative(), queuedRuns: z.int().nonnegative() }).optional(),
}
export const NodeRegistrationSchema = z.strictObject({ ...nodeCapabilities, id: text, tags: z.array(text),
  maxConcurrency: z.int().positive().default(1), metadata: z.record(z.string(), z.json()).optional() })
export const NodeHeartbeatSchema = z.strictObject({ ...nodeCapabilities, activeRuns: z.int().nonnegative().optional(), activeJobIds: z.array(text).optional(),
  health: z.strictObject({ uptimeMs: z.number().nonnegative().optional(), memoryFreeMb: z.number().nonnegative().optional(),
    loadAvg1m: z.number().nonnegative().optional() }).optional() })
export const DaemonHostInfoSchema = z.strictObject({
  hostname: z.string().trim().min(1), platform: z.string().trim().min(1), arch: z.string().trim().min(1),
  mode: z.enum(['dev', 'prod']), port: z.number().int().min(0).max(65535),
})
export type DaemonHostInfo = z.infer<typeof DaemonHostInfoSchema>
const acp = z.strictObject({
  driver: z.literal('acp'), cliPreset: CliPresetSchema, modelProfile: text.optional(),
  command: text.pipe(processString).optional(), args: z.array(processString).optional(),
})
const pi = z.strictObject({ driver: z.literal('pi'), modelProfile: text.optional(), provider: ProviderConfigSchema.optional() })
export const MainAgentRuntimeSchema = z.discriminatedUnion('driver', [acp, pi])
export type MainAgentRuntime = z.infer<typeof MainAgentRuntimeSchema>
export const MainAgentRuntimeSwitchRequestSchema = MainAgentRuntimeSchema
export const MainAgentRuntimeSummarySchema = z.discriminatedUnion('driver', [
  acp.omit({ command: true, args: true }).extend({ executionMode: z.enum(['acp', 'cli_fallback']).optional() }),
  pi.extend({ provider: ProviderSummarySchema.optional() }),
])
export type MainAgentRuntimeSummary = z.infer<typeof MainAgentRuntimeSummarySchema>
export const MainAgentRuntimeResponseSchema = z.strictObject({
  available: z.boolean(),
  running: z.boolean(),
  runtime: MainAgentRuntimeSummarySchema.nullable(),
  compiledConfigHash: text.nullable().optional(),
  presets: z.array(CliPresetSchema),
  roles: z.array(z.strictObject({ id: text, name: text, kind: z.enum(['main', 'specialist']), driver: text, cliPreset: CliPresetSchema.optional() })).optional(),
  providerApis: z.array(ProviderApiSchema),
  detectedPresets: z.array(DetectedAcpPresetSchema).optional(),
  autoConfigured: z.boolean().optional(),
  hostInfo: DaemonHostInfoSchema.optional(),
})
export type MainAgentRuntimeResponse = z.infer<typeof MainAgentRuntimeResponseSchema>
export const AcpDetectRequestSchema = z.strictObject({ autoConnect: z.boolean().optional() })
export type AcpDetectRequest = z.infer<typeof AcpDetectRequestSchema>

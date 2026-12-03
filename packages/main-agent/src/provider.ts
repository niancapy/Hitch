import { lazyStream, type Api, type Model } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import type { AgentOptions } from '@earendil-works/pi-agent-core'
import { createEnvSecretProvider, resolveSecretString, type SecretProvider } from '@hitch/core-assets'
import { ProviderConfigSchema, summarizeProvider, type ProviderConfig } from '@hitch/shared'

const providerTransports = {
  'openai-completions': openAICompletionsApi(),
  'anthropic-messages': anthropicMessagesApi(),
} as const

function hasAuthHeader(headers?: Record<string, string | null>) {
  if (!headers) return false
  return Object.entries(headers).some(([key, value]) =>
    ['authorization', 'x-api-key', 'cf-aig-authorization'].includes(key.toLowerCase())
    && typeof value === 'string' && value.trim().length > 0)
}

const providerStreamFn: AgentOptions['streamFn'] = (model, context, options) => {
  const transport = model.api === 'openai-completions' ? providerTransports['openai-completions']
    : model.api === 'anthropic-messages' ? providerTransports['anthropic-messages'] : undefined
  if (!transport) throw new Error('Unsupported provider API: ' + model.api)
  const headers = model.headers ? { ...model.headers, ...options?.headers } : options?.headers
  if (!options?.apiKey && !hasAuthHeader(headers)) {
    return lazyStream(model, async () => { throw new Error('No API key configured for provider: ' + model.provider) }, undefined, options?.signal)
  }
  return transport.streamSimple(model, context, { ...options, ...(headers && { headers }) })
}

export function resolveProviderModel(input: ProviderConfig, env = process.env, secrets: SecretProvider = createEnvSecretProvider(env)) {
  const config = ProviderConfigSchema.parse(input)
  const rawApiKey = config.apiKey ?? (env.HITCH_PROVIDER_API_KEY?.trim() || env.HITCH_MODEL_API_KEY?.trim() || undefined)
  const apiKey = rawApiKey === undefined ? undefined : ProviderConfigSchema.shape.apiKey.parse(rawApiKey)
  const key = resolveSecretString(apiKey ?? '', secrets)
  if (key.missing.length) throw new Error('Missing configured model key')
  const model: Model<Api> = { id: config.model, name: config.model, provider: config.provider, api: config.api,
    baseUrl: config.baseUrl, headers: config.headers, input: ['text'], reasoning: config.reasoning ?? false,
    contextWindow: config.contextWindow ?? 32768, maxTokens: config.maxTokens ?? 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
  return { model, getApiKey: () => key.resolved || undefined, streamFn: providerStreamFn, summary: summarizeProvider({ ...config, apiKey }) }
}

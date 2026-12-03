import type { Api, Model } from '@earendil-works/pi-ai'
import { createEnvSecretProvider, resolveSecretString, type SecretProvider } from '@hitch/core-assets'
import { ProviderConfigSchema, summarizeProvider, type ProviderConfig } from '@hitch/shared'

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
  return { model, getApiKey: () => key.resolved || undefined, summary: summarizeProvider({ ...config, apiKey }) }
}

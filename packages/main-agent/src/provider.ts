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

const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key', 'cf-aig-authorization'])
const ENDPOINT_AUTH_HEADERS = {
  'openai-completions': new Set(['authorization', 'cf-aig-authorization']),
  'anthropic-messages': new Set(['authorization', 'x-api-key', 'cf-aig-authorization']),
} as const

function hasEndpointAuthHeader(api: keyof typeof ENDPOINT_AUTH_HEADERS, headers?: Record<string, string | null>) {
  if (!headers) return false
  const allowed = ENDPOINT_AUTH_HEADERS[api]
  return Object.entries(headers).some(([key, value]) =>
    allowed.has(key.toLowerCase()) && typeof value === 'string' && value.trim().length > 0)
}

function extractHeaderSecrets(headers?: Record<string, string>) {
  const secrets: string[] = []
  if (!headers) return secrets
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_HEADERS.has(key.toLowerCase())) continue
    const trimmed = value.trim()
    if (!trimmed) continue
    secrets.push(trimmed)
    const stripped = trimmed.replace(/^[A-Za-z][A-Za-z0-9+.-]*\s+/, '').trim()
    if (stripped && stripped !== trimmed) secrets.push(stripped)
  }
  return secrets
}

function parseCustomHeaderEnv(raw?: string) {
  const entries = new Map<string, string>()
  if (!raw) return entries
  for (const line of raw.split('\n')) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    if (name) entries.set(name, line.slice(colon + 1).trim())
  }
  return entries
}

function hostInjectedHeaders(api: 'openai-completions' | 'anthropic-messages') {
  const injected = new Map<string, string | undefined>()
  if (api === 'openai-completions') {
    for (const [name, value] of parseCustomHeaderEnv(process.env.OPENAI_CUSTOM_HEADERS)) injected.set(name, value)
    if (process.env.OPENAI_ORG_ID) injected.set('openai-organization', process.env.OPENAI_ORG_ID)
    if (process.env.OPENAI_PROJECT_ID) injected.set('openai-project', process.env.OPENAI_PROJECT_ID)
  } else {
    for (const [name, value] of parseCustomHeaderEnv(process.env.ANTHROPIC_CUSTOM_HEADERS)) injected.set(name, value)
  }
  return injected
}

const providerStreamFn: AgentOptions['streamFn'] = (model, context, options) => {
  const api = model.api === 'openai-completions' ? 'openai-completions'
    : model.api === 'anthropic-messages' ? 'anthropic-messages' : undefined
  if (!api) throw new Error('Unsupported provider API: ' + model.api)
  const transport = providerTransports[api]
  const headers = model.headers ? { ...model.headers, ...options?.headers } : options?.headers
  if (!options?.apiKey && !hasEndpointAuthHeader(api, headers)) {
    return lazyStream(model, async () => { throw new Error('No API key configured for provider: ' + model.provider) }, undefined, options?.signal)
  }
  const configured = new Map<string, string>()
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (typeof value === 'string') configured.set(key.toLowerCase(), value)
  }
  const apiKeyAuth = options?.apiKey
    ? api === 'openai-completions' || model.provider === 'github-copilot' || options.apiKey.includes('sk-ant-oat')
      ? { name: 'authorization', value: 'Bearer ' + options.apiKey }
      : { name: 'x-api-key', value: options.apiKey }
    : undefined
  const injected = hostInjectedHeaders(api)
  const baseFetch = options?.fetch ?? globalThis.fetch
  const isolatedFetch: typeof fetch = (input, init) => {
    const nextHeaders = new Headers(input instanceof Request ? input.headers : undefined)
    if (init?.headers) new Headers(init.headers).forEach((value, key) => nextHeaders.set(key, value))
    for (const name of injected.keys()) {
      if (configured.has(name)) {
        nextHeaders.set(name, configured.get(name)!)
        continue
      }
      if (apiKeyAuth && name === apiKeyAuth.name) {
        nextHeaders.set(name, apiKeyAuth.value)
        continue
      }
      if (name === 'content-type' || name === 'accept') {
        if (name === 'accept' || init?.body !== undefined || nextHeaders.has('content-type')) {
          nextHeaders.set(name, 'application/json')
        }
        continue
      }
      nextHeaders.delete(name)
    }
    return baseFetch(input, { ...init, headers: nextHeaders })
  }
  return transport.streamSimple(model, context, { ...options, ...(headers && { headers }), fetch: isolatedFetch })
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
  const redactedSecrets = [...new Set([
    ...(key.resolved ? [key.resolved] : []),
    ...extractHeaderSecrets(config.headers),
  ])].sort((a, b) => b.length - a.length)
  return {
    model,
    getApiKey: () => key.resolved || undefined,
    streamFn: providerStreamFn,
    redactedSecrets,
    summary: summarizeProvider({ ...config, apiKey }),
  }
}

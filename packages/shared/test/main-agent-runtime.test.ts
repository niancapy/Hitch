import { expect, it } from 'vitest'
import { CliPresetSchema, MainAgentRuntimeSchema, MainAgentRuntimeResponseSchema, MainAgentRuntimeSwitchRequestSchema,
  ProviderConfigSchema, summarizeProvider } from '../src/index.js'

const provider = { api: 'openai-completions', model: 'test-model', baseUrl: 'https://gateway.example/v1' }

it.each(['http:example.org', 'http:/test', 'https:///test', '/relative', 'ftp://test', 'https://', 'http://x:bad'])
  ('rejects invalid HTTP endpoint %s', baseUrl => {
    expect(ProviderConfigSchema.safeParse({ ...provider, baseUrl }).success).toBe(false)
  })

it.each(['fixture-key', 'secret://gateway_key', undefined])('returns only public provider fields', apiKey => {
  const config = ProviderConfigSchema.parse({ ...provider, apiKey, headers: { Authorization: 'fixture-header' } })
  const summary = summarizeProvider(config)
  expect(summary).toEqual({ provider: 'custom', api: provider.api, model: provider.model, hasApiKey: apiKey !== undefined })
  expect(MainAgentRuntimeResponseSchema.parse({ driver: 'pi', provider: summary })).toEqual({ driver: 'pi', provider: summary })
  expect(MainAgentRuntimeResponseSchema.safeParse({ driver: 'pi', provider: { ...summary, ...config } }).success).toBe(false)
})

it('validates both switch requests and rejects mixed drivers', () => {
  expect(CliPresetSchema.parse('antigravity')).toBe('antigravity')
  for (const runtime of [{ driver: 'acp', cliPreset: 'codex' }, { driver: 'pi' },
    { driver: 'pi', provider: { ...provider, api: 'anthropic-messages', baseUrl: 'http://localhost:8080' } }]) {
    expect(MainAgentRuntimeSwitchRequestSchema.parse(runtime)).toMatchObject(runtime)
  }
  for (const runtime of [{ driver: 'acp' }, { driver: 'acp', cliPreset: 'codex', provider },
    { driver: 'pi', cliPreset: 'antigravity' }, { driver: 'pi', provider: { ...provider, apiKey: 'secret://' } }]) {
    expect(MainAgentRuntimeSchema.safeParse(runtime).success).toBe(false)
  }
})

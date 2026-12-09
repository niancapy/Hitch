import { expect, it } from 'vitest'
import { CliPresetSchema, MainAgentRuntimeSchema, MainAgentRuntimeResponseSchema, MainAgentRuntimeSwitchRequestSchema,
  DetectedAcpPresetSchema, ProviderConfigSchema, summarizeProvider } from '../src/index.js'

const provider = { api: 'openai-completions', model: 'test-model', baseUrl: 'https://gateway.example/v1' }

it.each(['http:example.org', 'http:/test', 'https:///test', '/relative', 'ftp://test', 'https://', 'http://x:bad',
  'https://user@gateway.example', 'https://:pass@gateway.example', 'https://gateway.example/v1?key=fixture',
  'https://gateway.example/v1#fragment', 'https://gateway.example/v1?', 'https://gateway.example/v1#'])
  ('rejects invalid HTTP endpoint %s', baseUrl => {
    expect(ProviderConfigSchema.safeParse({ ...provider, baseUrl }).success).toBe(false)
  })

it.each(['fixture-key', 'secret://gateway_key', undefined])('returns only public provider fields', apiKey => {
  const config = ProviderConfigSchema.parse({ ...provider, apiKey, headers: { Authorization: 'fixture-header' } })
  const summary = summarizeProvider(config)
  expect(summary).toEqual({ provider: 'custom', ...provider, hasApiKey: apiKey !== undefined })
  const response = { available: true, running: true, compiledConfigHash: 'config-hash',
    presets: ['antigravity', 'codex'], providerApis: [provider.api], runtime: { driver: 'pi', provider: summary } }
  expect(MainAgentRuntimeResponseSchema.parse(response)).toEqual(response)
  expect(MainAgentRuntimeResponseSchema.safeParse({ ...response, runtime: { driver: 'pi', provider: config } }).success).toBe(false)
  expect(MainAgentRuntimeResponseSchema.safeParse({ ...response,
    runtime: { driver: 'pi', provider: { ...summary, headers: config.headers } } }).success).toBe(false)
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

it('accepts unconfigured and ACP responses', () => {
  const response = { available: false, running: false, runtime: null, presets: ['codex'], providerApis: [] }
  expect(MainAgentRuntimeResponseSchema.parse(response)).toEqual(response)
  const acp = { ...response, available: true, compiledConfigHash: null, runtime: { driver: 'acp', cliPreset: 'codex' } }
  expect(MainAgentRuntimeResponseSchema.parse(acp)).toEqual(acp)
})

it('rejects NUL in switch requests and permits clearing argv', () => {
  const acp = { driver: 'acp', cliPreset: 'codex', args: [] }
  expect(MainAgentRuntimeSwitchRequestSchema.parse(acp)).toEqual(acp)
  for (const invalid of [{ command: 'tool\0' }, { args: ['a\0b'] }]) {
    expect(MainAgentRuntimeSwitchRequestSchema.safeParse({ ...acp, ...invalid }).success).toBe(false)
  }
})

it('enforces detected ACP availability and resolved path invariants', () => {
  const detected = { preset: 'codex', mode: 'cli_fallback', available: true, command: 'codex', args: ['exec'],
    resolvedPath: '/usr/bin/codex', source: 'default' }
  expect(DetectedAcpPresetSchema.parse(detected)).toEqual(detected)
  expect(DetectedAcpPresetSchema.safeParse({ ...detected, available: false }).success).toBe(false)
  expect(DetectedAcpPresetSchema.safeParse({ ...detected, resolvedPath: null }).success).toBe(false)
  expect(DetectedAcpPresetSchema.safeParse({ ...detected, command: 'codex\0' }).success).toBe(false)
  expect(DetectedAcpPresetSchema.safeParse({ ...detected, extra: true }).success).toBe(false)
})

it('keeps runtime response additions optional and validates them when present', () => {
  const response = { available: true, running: false, runtime: { driver: 'acp', cliPreset: 'codex',
    executionMode: 'cli_fallback' }, presets: ['codex'], providerApis: [], autoConfigured: true,
    hostInfo: { hostname: 'host', platform: 'linux', arch: 'x64', mode: 'dev', port: 0 } }
  expect(MainAgentRuntimeResponseSchema.parse(response)).toEqual(response)
  expect(MainAgentRuntimeResponseSchema.safeParse({ ...response, hostInfo: { ...response.hostInfo, port: 65536 } }).success).toBe(false)
})

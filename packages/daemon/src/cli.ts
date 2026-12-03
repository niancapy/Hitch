#!/usr/bin/env node
import { resolve } from 'node:path'
import { createDaemon } from './daemon.js'
import { createEnvSecretProvider, resolveSecretString } from '@hitch/core-assets'
import type { Model } from '@earendil-works/pi-ai'

async function main() {
  const env = process.env
  const id = env.HITCH_MODEL_ID
  const baseUrl = env.HITCH_MODEL_BASE_URL
  const model: Model<'openai-completions'> | undefined = id && baseUrl ? {
    id, name: id, baseUrl, api: 'openai-completions', provider: 'magpie', input: ['text'],
    reasoning: false, contextWindow: 32768, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } : undefined
  const key = resolveSecretString(env.HITCH_MODEL_API_KEY ?? '', createEnvSecretProvider())
  if (key.missing.length) throw new Error('Missing configured model key')
  const mode = env.HITCH_MODE ?? 'dev'
  if (mode !== 'dev' && mode !== 'prod') throw new Error('Invalid HITCH_MODE')
  const daemon = createDaemon({ model, getApiKey: () => key.resolved || undefined,
    config: { repoRoot: process.cwd(), vaultDir: resolve(env.HITCH_VAULT_DIR ?? 'vault'),
      runtimeDir: resolve(env.HITCH_RUNTIME_DIR ?? '.runtime'), mode, authToken: env.HITCH_AUTH_TOKEN,
      port: env.HITCH_PORT === undefined ? undefined : Number(env.HITCH_PORT) } })
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    void daemon.close().catch(error => { console.error(error.message); process.exitCode = 1 })
  })
  console.log((await daemon.start()).url)
}
main().catch(error => { console.error(error.message); process.exitCode = 1 })

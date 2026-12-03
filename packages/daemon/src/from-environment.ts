import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createDaemon } from './daemon.js'
import { createEnvSecretProvider, resolveSecretString } from '@hitch/core-assets'
import type { Model } from '@earendil-works/pi-ai'

export function daemonFromEnvironment(repoRoot: string, env: NodeJS.ProcessEnv) {
  const id = env.HITCH_MODEL_ID
  const baseUrl = env.HITCH_MODEL_BASE_URL
  const model: Model<'openai-completions'> | undefined = id && baseUrl ? {
    id, name: id, baseUrl, api: 'openai-completions', provider: 'magpie', input: ['text'],
    reasoning: false, contextWindow: 32768, maxTokens: 4096,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  } : undefined
  const key = resolveSecretString(env.HITCH_MODEL_API_KEY ?? '', createEnvSecretProvider(env))
  if (key.missing.length) throw new Error('Missing configured model key')
  const mode = env.HITCH_MODE ?? 'dev'
  if (mode !== 'dev' && mode !== 'prod') throw new Error('Invalid HITCH_MODE')
  let repoRulesMd: string | undefined
  try { repoRulesMd = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return createDaemon({ model, repoRulesMd, getApiKey: () => key.resolved || undefined,
    config: { repoRoot, vaultDir: resolve(repoRoot, env.HITCH_VAULT_DIR ?? 'vault'),
      runtimeDir: resolve(repoRoot, env.HITCH_RUNTIME_DIR ?? '.runtime'), mode, host: env.HITCH_HOST, authToken: env.HITCH_AUTH_TOKEN,
      port: env.HITCH_PORT === undefined ? undefined : Number(env.HITCH_PORT) } })
}

import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createDaemon } from './daemon.js'
import { createEnvSecretProvider } from '@hitch/core-assets'
import { ProviderConfigSchema } from '@hitch/shared'

export function daemonFromEnvironment(repoRoot: string, env: NodeJS.ProcessEnv) {
  const model = env.HITCH_PROVIDER_MODEL ?? env.HITCH_MODEL_ID
  const baseUrl = env.HITCH_PROVIDER_BASE_URL ?? env.HITCH_MODEL_BASE_URL
  const provider = (model !== undefined || baseUrl !== undefined || env.HITCH_PROVIDER_API !== undefined)
    ? ProviderConfigSchema.parse({ model, baseUrl, provider: env.HITCH_PROVIDER_NAME ?? (env.HITCH_MODEL_ID ? 'magpie' : 'custom'),
        api: env.HITCH_PROVIDER_API ?? 'openai-completions', apiKey: env.HITCH_PROVIDER_API_KEY ?? env.HITCH_MODEL_API_KEY }) : undefined
  const mode = env.HITCH_MODE ?? 'dev'
  const corsOrigins = env.HITCH_CORS_ORIGINS?.trim()
  if (mode !== 'dev' && mode !== 'prod') throw new Error('Invalid HITCH_MODE')
  let repoRulesMd: string | undefined
  try { repoRulesMd = readFileSync(join(repoRoot, 'AGENTS.md'), 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  return createDaemon({ provider, env, repoRulesMd, secretProvider: createEnvSecretProvider(env),
    config: { repoRoot, vaultDir: resolve(repoRoot, env.HITCH_VAULT_DIR ?? 'vault'),
      worktreeRetentionHours: env.HITCH_WORKTREE_RETENTION_HOURS === undefined ? undefined : Number(env.HITCH_WORKTREE_RETENTION_HOURS),
      webDistDir: resolve(repoRoot, env.HITCH_WEB_DIST_DIR ?? 'apps/web/dist'),
      runtimeDir: resolve(repoRoot, env.HITCH_RUNTIME_DIR ?? '.runtime'), mode, host: env.HITCH_HOST, authToken: env.HITCH_AUTH_TOKEN,
      corsOrigins: corsOrigins ? corsOrigins.split(',').map(origin => origin.trim()) : undefined,
      port: env.HITCH_PORT === undefined ? undefined : Number(env.HITCH_PORT) } })
}

import { extractSecretName, isSecretRef } from '@hitch/shared'
import { z } from 'zod'

export type SecretResolver = (name: string) => string | undefined
const text = z.string().trim().min(1)
const credential = z.string().refine(value => value.trim().length > 0 && !value.trim().startsWith('secret://'))
const url = z.url({ protocol: /^https?$/ })
const schema = z.object({
  daemonUrl: url, apiBaseUrl: url, authToken: credential.optional(),
  appId: credential, appSecret: credential, verificationToken: credential, encryptKey: credential.optional(),
  approvalChatId: credential, host: text, port: z.int().min(0).max(65535),
  chats: z.array(text).optional(), users: z.array(text).optional(), triggerPrefix: z.string().optional(),
  promptTimeoutMs: z.int().positive().max(2147483647).optional(),
})
export type Config = z.infer<typeof schema>

export function resolveConfig(input: Config, secretResolver?: SecretResolver): Config {
  const config = { ...input }
  for (const field of ['authToken', 'appId', 'appSecret', 'verificationToken', 'encryptKey', 'approvalChatId'] as const) {
    const value = config[field]
    if (typeof value === 'string' && isSecretRef(value)) {
      try {
        const resolved = secretResolver?.(extractSecretName(value)!)
        if (resolved === undefined) throw new Error()
        config[field] = resolved
      } catch { throw new Error('Invalid ' + field) }
    }
  }
  const result = schema.safeParse(config)
  if (!result.success) throw new Error('Invalid ' + result.error.issues[0]!.path.join('.'))
  return result.data
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, secretResolver?: SecretResolver) {
  const list = (value?: string) => value === undefined ? undefined : value.split(',').map(id => id.trim()).filter(Boolean)
  return resolveConfig({
    daemonUrl: env.HITCH_DAEMON_URL ?? 'http://127.0.0.1:7421',
    authToken: env.HITCH_AUTH_TOKEN,
    apiBaseUrl: env.HITCH_FEISHU_API_BASE_URL ?? 'https://open.feishu.cn',
    appId: env.HITCH_FEISHU_APP_ID ?? '', appSecret: env.HITCH_FEISHU_APP_SECRET ?? '',
    verificationToken: env.HITCH_FEISHU_VERIFICATION_TOKEN ?? '', encryptKey: env.HITCH_FEISHU_ENCRYPT_KEY,
    approvalChatId: env.HITCH_FEISHU_APPROVAL_CHAT_ID ?? '',
    host: env.HITCH_BOT_BRIDGE_HOST ?? '127.0.0.1', port: Number(env.HITCH_BOT_BRIDGE_PORT ?? 7425),
    chats: list(env.HITCH_FEISHU_ALLOWLIST_CHAT_IDS), users: list(env.HITCH_FEISHU_ALLOWLIST_OPEN_IDS),
    triggerPrefix: env.HITCH_FEISHU_TRIGGER_PREFIX,
    promptTimeoutMs: env.HITCH_BOT_BRIDGE_PROMPT_TIMEOUT_MS === undefined ? undefined : Number(env.HITCH_BOT_BRIDGE_PROMPT_TIMEOUT_MS),
  }, secretResolver)
}

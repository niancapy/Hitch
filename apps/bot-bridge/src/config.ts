import { extractSecretName, isSecretRef } from '@hitch/shared'
import { z } from 'zod'

export function loadConfig(env: NodeJS.ProcessEnv = process.env, secretResolver?: (name: string) => string | undefined) {
  function credential(key: string, optional: true): string | undefined
  function credential(key: string): string
  function credential(key: string, optional = false) {
    let value = env['HITCH_' + key]
    if (value === undefined && optional) return
    if (value && isSecretRef(value)) value = secretResolver?.(extractSecretName(value)!)
    if (!value?.trim() || value.startsWith('secret://')) throw new Error('Invalid HITCH_' + key)
    return value
  }
  const url = z.url({ protocol: /^https?$/ })
  const list = (value?: string) => value === undefined ? undefined : value.split(',').map(id => id.trim()).filter(Boolean)
  return {
    daemonUrl: url.parse(env.HITCH_DAEMON_URL ?? 'http://127.0.0.1:7421'),
    authToken: credential('AUTH_TOKEN', true),
    apiBaseUrl: url.parse(env.HITCH_FEISHU_API_BASE_URL ?? 'https://open.feishu.cn'),
    appId: credential('FEISHU_APP_ID'), appSecret: credential('FEISHU_APP_SECRET'),
    verificationToken: credential('FEISHU_VERIFICATION_TOKEN'), encryptKey: credential('FEISHU_ENCRYPT_KEY', true),
    approvalChatId: credential('FEISHU_APPROVAL_CHAT_ID'),
    host: env.HITCH_BOT_BRIDGE_HOST ?? '127.0.0.1',
    port: z.coerce.number().int().min(0).max(65535).parse(env.HITCH_BOT_BRIDGE_PORT ?? 7425),
    chats: list(env.HITCH_FEISHU_ALLOWLIST_CHAT_IDS), users: list(env.HITCH_FEISHU_ALLOWLIST_OPEN_IDS),
    triggerPrefix: env.HITCH_FEISHU_TRIGGER_PREFIX,
  }
}
export type Config = ReturnType<typeof loadConfig>

import { z } from 'zod'
import { resolveConfig, type Config, type SecretResolver } from './config.js'

export class FeishuError extends Error {
  constructor(readonly status: number, readonly apiCode?: number) {
    super(apiCode === undefined ? 'Feishu HTTP ' + status : 'Feishu API code ' + apiCode)
  }
}
export class FeishuClient {
  private cached?: { token: string, until: number }
  private pending?: Promise<string>
  private botId?: string
  constructor(private config: Config, private now = Date.now, resolver?: SecretResolver) {
    this.config = resolveConfig(config, resolver)
  }

  private async request(path: string, body?: object, token?: string): Promise<unknown> {
    const response = await fetch(new URL('/open-apis/' + path, this.config.apiBaseUrl), {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    })
    if (!response.ok) { await response.body?.cancel(); throw new FeishuError(response.status) }
    const data: unknown = await response.json()
    const { code } = z.object({ code: z.int() }).parse(data)
    if (code !== 0) throw new FeishuError(response.status, code)
    return data
  }
  async getTenantAccessToken(): Promise<string> {
    if (this.cached && this.now() < this.cached.until) return this.cached.token
    this.pending ??= this.request('auth/v3/tenant_access_token/internal', {
      app_id: this.config.appId, app_secret: this.config.appSecret,
    }).then(data => {
      const { expire, tenant_access_token } = z.object({ expire: z.number().positive(), tenant_access_token: z.string().min(1) }).parse(data)
      this.cached = { token: tenant_access_token, until: this.now() + 1000 * (expire - Math.min(60, expire / 2)) }
      return tenant_access_token
    }).finally(() => { this.pending = undefined })
    return this.pending
  }
  async getBotOpenId() {
    if (!this.botId) {
      const info = await this.request('bot/v3/info', undefined, await this.getTenantAccessToken())
      this.botId = z.object({ bot: z.object({ open_id: z.string().min(1) }) }).parse(info).bot.open_id
    }
    return this.botId
  }
  private async message(path: string, body: object) { await this.request(path, body, await this.getTenantAccessToken()) }
  sendTextMessage(id: string, text: string, type: 'open_id' | 'chat_id' = 'chat_id') {
    return this.message('im/v1/messages?receive_id_type=' + type, { receive_id: id, msg_type: 'text', content: JSON.stringify({ text }) })
  }
  replyTextMessage(id: string, text: string) {
    return this.message('im/v1/messages/' + encodeURIComponent(id) + '/reply', { msg_type: 'text', content: JSON.stringify({ text }) })
  }
  sendInteractiveCard(chat: string, card: object, uuid?: string) {
    return this.message('im/v1/messages?receive_id_type=chat_id', { receive_id: chat, uuid, msg_type: 'interactive', content: JSON.stringify(card) })
  }
}

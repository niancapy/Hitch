import { z } from 'zod'
import { approvalCard, updatedCard } from './approval-cards.js'
import { DaemonClient, DaemonError } from './daemon-client.js'
import { FeishuClient } from './feishu-client.js'
import type { Config } from './config.js'

const id = z.string().min(1)
const messageSchema = z.object({
  header: z.object({ event_id: id }),
  event: z.object({
    sender: z.object({ sender_type: id, sender_id: z.object({ open_id: id.optional() }) }),
    message: z.object({
      message_id: id, chat_id: id, chat_type: z.enum(['p2p', 'group']), message_type: id, content: z.string(),
      mentions: z.array(z.object({ key: id, id: z.object({ open_id: id.optional() }) })).optional(),
    }),
  }),
})
const callback = z.object({
  header: z.object({ event_type: z.literal('card.action.trigger') }),
  event: z.object({
    context: z.object({ open_chat_id: id }), operator: z.object({ open_id: id }),
    action: z.object({
      value: z.object({ approval_id: id, decision: z.enum(['approved', 'rejected']) }),
      form_value: z.object({ decision_note: z.string().optional() }).optional(), input_value: z.string().optional(),
    }),
  }),
})
export class WebhookError extends Error {
  constructor(readonly status: number) { super('Webhook request failed') }
}
export class Bridge {
  readonly daemon: DaemonClient
  readonly feishu: FeishuClient
  private seen = new Map<string, number>()
  private jobs = new Set<Promise<void>>()
  constructor(private config: Config, private now = Date.now) {
    this.daemon = new DaemonClient(config)
    this.feishu = new FeishuClient(config, now)
  }
  start() {
    this.daemon.start(async event => {
      if (event.event_type !== 'approval_requested') return
      const { approval_id } = z.object({ approval_id: id }).parse(JSON.parse(event.payload_json))
      const row = (await this.daemon.approvals()).find(row => row.id === approval_id)
      if (row) await this.feishu.sendInteractiveCard(this.config.approvalChatId, approvalCard(row))
    })
  }
  async close() { await Promise.all([this.daemon.close(), ...this.jobs]) }
  private authorize(chat: string, user?: string) {
    if ((this.config.chats && !this.config.chats.includes(chat)) ||
        (this.config.users && (!user || !this.config.users.includes(user)))) throw new WebhookError(403)
  }
  message(payload: unknown) {
    const { header, event: { message, sender } } = messageSchema.parse(payload)
    if (sender.sender_type !== 'user') return
    this.authorize(message.chat_id, sender.sender_id.open_id)
    if (message.message_type !== 'text') return
    let { text } = z.object({ text: z.string() }).parse(JSON.parse(message.content))
    const prefix = this.config.triggerPrefix
    const mentions = message.mentions ?? []
    const checkMention = message.chat_type === 'group' && !(prefix && text.startsWith(prefix))
    if (checkMention && !mentions.length) return
    if (!checkMention && message.chat_type === 'group' && prefix) text = text.slice(prefix.length)
    const now = this.now()
    const keys = ['event/' + header.event_id, 'message/' + message.message_id]
    if (keys.some(key => (this.seen.get(key) ?? 0) > now)) return
    for (const key of keys) {
      this.seen.delete(key)
      this.seen.set(key, now + 600000)
      if (this.seen.size > 8192) this.seen.delete(this.seen.keys().next().value!)
    }
    const run = async () => {
      let reply: string
      try {
        if (checkMention) {
          const bot = await this.feishu.getBotOpenId()
          if (!mentions.some(m => m.id.open_id === bot && text.match(/@_user_\d+/g)?.includes(m.key))) return
        }
        if (message.chat_type === 'group') text = text.replace(/@_user_\d+/g, '').trim()
        if (!text.trim()) return
        reply = await this.daemon.prompt(text)
      } catch (error) {
        reply = error instanceof DaemonError && error.status === 409 ? '主 Agent 正忙，请稍后重试。' : '主 Agent 请求失败，请稍后重试。'
      }
      await this.feishu.replyTextMessage(message.message_id, reply)
    }
    const job = run().catch(() => console.error('Feishu reply delivery failed')).finally(() => this.jobs.delete(job))
    this.jobs.add(job)
  }
  async card(payload: unknown) {
    const { event: { action, operator, context } } = callback.parse(payload)
    this.authorize(context.open_chat_id, operator.open_id)
    if (context.open_chat_id !== this.config.approvalChatId) throw new WebhookError(403)
    const { approval_id, decision } = action.value
    const note = action.form_value?.decision_note ?? action.input_value
    try {
      await this.daemon.decide(approval_id, decision, note)
      return updatedCard(approval_id, decision, note)
    } catch (error) {
      if (error instanceof DaemonError && (error.status === 404 || error.status === 409))
        return updatedCard(approval_id, error.status === 404 ? 'missing' : 'conflict')
      throw new WebhookError(502)
    }
  }
}

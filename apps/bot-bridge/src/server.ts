import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { z } from 'zod'
import { Bridge, WebhookError } from './bridge.js'
import { resolveConfig, type Config, type SecretResolver } from './config.js'
import { decryptEvent, tokenMatches, verifySignature } from './feishu-crypto.js'

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1048576) { req.resume(); throw new WebhookError(413) }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
const envelope = z.object({
  type: z.string().optional(), token: z.string().optional(),
  header: z.object({ token: z.string(), event_type: z.string() }).optional(),
})
export async function startServer(input: Config, now = Date.now, resolver?: SecretResolver) {
  const config = resolveConfig(input, resolver)
  const bridge = new Bridge(config, now)
  async function route(req: IncomingMessage) {
    if (req.method === 'GET' && req.url === '/health')
      return { status: bridge.daemon.streamState === 'error' ? 'error' : 'ok', sse: bridge.daemon.streamState, lastSseFailure: bridge.daemon.lastFailure, encrypted: Boolean(config.encryptKey) }
    if (req.method !== 'POST' || !['/feishu/events', '/feishu/card-actions'].includes(req.url ?? '')) throw new WebhookError(404)
    const raw = await body(req)
    if (config.encryptKey && !verifySignature(req.headers, raw, config.encryptKey, now())) throw new WebhookError(403)
    let data: unknown = JSON.parse(raw.toString('utf8'))
    if (config.encryptKey) {
      const encrypted = z.object({ encrypt: z.string() }).parse(data)
      data = JSON.parse(decryptEvent(encrypted.encrypt, config.encryptKey))
    }
    const event = envelope.parse(data)
    const token = event.header ? event.header.token : event.token
    if (!token || !tokenMatches(token, config.verificationToken)) throw new WebhookError(403)
    if (event.type === 'url_verification') return z.object({ challenge: z.string() }).parse(data)
    if (req.url === '/feishu/card-actions') return bridge.card(data)
    if (event.header?.event_type === 'im.message.receive_v1') bridge.message(data)
    return {}
  }
  const server = createServer({ requestTimeout: 15000 }, async (req, res) => {
    try {
      const result = await route(req)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
    } catch (error) {
      const status = error instanceof WebhookError ? error.status : 400
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'Request failed', status }))
    }
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(config.port, config.host, resolve))
  bridge.start()
  return { port: (server.address() as AddressInfo).port, async close() {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
    await bridge.close()
  } }
}

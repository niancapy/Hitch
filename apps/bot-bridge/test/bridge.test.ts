import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { encryptEvent, FeishuClient, loadConfig, startServer, type Config } from '../src/index.js'

const env = { HITCH_FEISHU_APP_ID: 'fixture-app', HITCH_FEISHU_APP_SECRET: 'fixture-secret',
  HITCH_FEISHU_VERIFICATION_TOKEN: 'fixture-verification', HITCH_AUTH_TOKEN: 'fixture-auth',
  HITCH_FEISHU_APPROVAL_CHAT_ID: 'room', HITCH_BOT_BRIDGE_PORT: '0' }
const token = env.HITCH_FEISHU_VERIFICATION_TOKEN
const key = 'fixture-encryption'
const now = 1700000000000
const cleanup: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function mock(handler: (req: IncomingMessage, res: ServerResponse, body: string) => void) {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    handler(req, res, Buffer.concat(chunks).toString())
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))
  return 'http://127.0.0.1:' + (server.address() as AddressInfo).port
}
const row = { id: 'approval', task_id: null, run_id: null, source: 'main_agent_tool', action_summary: '检查任务',
  payload_json: '{"tool":"read"}', status: 'pending', decision_note: null, decided_via: null, created_at: 10, decided_at: null }
async function fixture(options: Partial<Config> = {}) {
  const prompts: string[] = [], decisions: string[] = [], deliveries: { path: string, body: string }[] = []
  const streams: { res: ServerResponse, path: string, cursor: string | string[] | undefined }[] = []
  const state = { promptStatus: 200, decideStatus: 200 }
  const daemonUrl = await mock((req, res, body) => {
    if (req.headers.authorization !== 'Bearer ' + env.HITCH_AUTH_TOKEN) { res.writeHead(401).end(); return }
    if (req.url?.startsWith('/api/events/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders()
      streams.push({ res, path: req.url, cursor: req.headers['last-event-id'] })
    } else if (req.url === '/api/main-agent/prompt') {
      prompts.push(body)
      res.writeHead(state.promptStatus).end(JSON.stringify({ text: '回复' }))
    } else if (req.url === '/api/approvals') res.end(JSON.stringify([row]))
    else if (req.url === '/api/approvals/approval/decide') {
      decisions.push(body)
      res.writeHead(state.decideStatus).end(JSON.stringify({ ...row, ...JSON.parse(body) }))
    } else res.writeHead(404).end()
  })
  const apiBaseUrl = await mock((req, res, body) => {
    if (req.url?.includes('/tenant_access_token/')) { res.end(JSON.stringify({ code: 0, expire: 3600, tenant_access_token: 'fixture-tenant' })); return }
    if (req.headers.authorization !== 'Bearer fixture-tenant') { res.writeHead(401).end(); return }
    if (req.url === '/open-apis/bot/v3/info') res.end(JSON.stringify({ code: 0, bot: { open_id: 'bot' } }))
    else {
      deliveries.push({ path: req.url!, body })
      res.end('{"code":0}')
    }
  })
  const server = await startServer({ ...loadConfig(env), apiBaseUrl, daemonUrl, ...options }, () => now)
  cleanup.push(server.close)
  const url = 'http://127.0.0.1:' + server.port
  const post = (body: string, headers = {}, path = 'events') => fetch(url + '/feishu/' + path, { method: 'POST', headers, body })
  return { url, post, prompts, decisions, deliveries, streams, state }
}
const challenge = { type: 'url_verification', token, challenge: 'challenge' }
function signed(body: string, seconds = now / 1000) {
  return { 'x-lark-request-timestamp': String(seconds), 'x-lark-request-nonce': 'fixture-nonce',
    'x-lark-signature': createHash('sha256').update(seconds + 'fixture-nonce' + key + body).digest('hex') }
}
function encrypted(payload: object) { return JSON.stringify({ encrypt: encryptEvent(JSON.stringify(payload), key) }) }

it('resolves injected credentials and rejects missing, nested and malformed references or unsupported URLs', () => {
  const ref = { ...env, HITCH_FEISHU_APP_SECRET: 'secret://app' }
  expect(loadConfig(ref, name => name === 'app' ? 'resolved' : undefined).appSecret).toBe('resolved')
  expect(() => loadConfig(ref)).toThrow()
  expect(() => loadConfig(ref, () => 'secret://nested')).toThrow()
  expect(() => loadConfig({ ...env, HITCH_FEISHU_APP_SECRET: 'secret://' })).toThrow()
  for (const field of ['HITCH_DAEMON_URL', 'HITCH_FEISHU_API_BASE_URL']) expect(() => loadConfig({ ...env, [field]: 'file:///tmp' })).toThrow()
})
it('authenticates plaintext challenge, caps body bytes and exposes only status', async () => {
  const f = await fixture()
  expect(await (await f.post(JSON.stringify(challenge))).json()).toEqual({ challenge: 'challenge' })
  expect((await f.post(JSON.stringify({ ...challenge, token: 'wrong' }))).status).toBe(403)
  expect((await f.post('x'.repeat(1048577))).status).toBe(413)
  expect(await (await fetch(f.url + '/health')).json()).toEqual({ status: 'ok', sse: 'connected', encrypted: false })
})
it('requires signature, fresh timestamp, authenticated encrypted envelope and inner token', async () => {
  const f = await fixture({ encryptKey: key })
  const body = encrypted(challenge)
  expect(await (await f.post(body, signed(body))).json()).toEqual({ challenge: 'challenge' })
  expect((await f.post(body)).status).toBe(403)
  expect((await f.post(body, { ...signed(body), 'x-lark-signature': '0'.repeat(64) })).status).toBe(403)
  for (const delta of [-301, 301]) expect((await f.post(body, signed(body, now / 1000 + delta))).status).toBe(403)
  const wrong = encrypted({ ...challenge, token: 'invalid' })
  expect((await f.post(wrong, signed(wrong))).status).toBe(403)
  for (const bad of [JSON.stringify(challenge), ...['not base64', 'AA==', Buffer.alloc(32).toString('base64')].map(encrypt => JSON.stringify({ encrypt }))]) {
    const r = await f.post(bad, signed(bad))
    expect(r.status).toBe(400)
    expect(await r.text()).toBe('{"error":"Request failed","status":400}')
  }
})
function message(id: string, chat_type = 'p2p', text = 'hello', mention = 'bot') {
  return { header: { event_id: id, token, event_type: 'im.message.receive_v1' }, event: {
    sender: { sender_type: 'user', sender_id: { open_id: 'person' } },
    message: { message_id: id, chat_id: 'room', chat_type, message_type: 'text', content: JSON.stringify({ text }),
      mentions: [{ key: '@_user_1', id: { open_id: mention } }] },
  } }
}
it('routes private and addressed group messages, filters identities and deduplicates both IDs', async () => {
  const f = await fixture({ chats: ['room'], users: ['person'] })
  const send = (m: ReturnType<typeof message>) => f.post(JSON.stringify(m))
  const first = message('one')
  expect((await send(first)).status).toBe(200)
  await send(first)
  await send({ ...first, header: { ...first.header, event_id: 'retry' } })
  const bot = message('bot')
  bot.event.sender.sender_type = 'app'
  await send(bot)
  const denied = message('denied')
  denied.event.message.chat_id = 'other'
  expect((await send(denied)).status).toBe(403)
  denied.event.message.chat_id = 'room'
  denied.event.sender.sender_id.open_id = 'other'
  expect((await send(denied)).status).toBe(403)
  await send(message('unmentioned', 'group'))
  await send(message('other', 'group', '@_user_1 hello', 'human'))
  await send(message('group', 'group', '@_user_1 任务'))
  await vi.waitFor(() => expect(f.deliveries).toHaveLength(2))
  expect(f.prompts.map(p => JSON.parse(p))).toEqual([{ text: 'hello' }, { text: '任务' }])
  expect(f.deliveries.map(d => d.path)).toContain('/open-apis/im/v1/messages/group/reply')
  expect(JSON.parse(f.deliveries[0]!.body).content).toBe('{"text":"回复"}')
  f.state.promptStatus = 409
  await send(message('busy'))
  await vi.waitFor(() => expect(f.deliveries.at(-1)?.body).toContain('正忙'))
})
it('refreshes tenant token early, shares concurrent requests and recovers after API failure', async () => {
  let count = 0, clock = now
  const apiBaseUrl = await mock((req, res, body) => {
    if (req.url !== '/open-apis/auth/v3/tenant_access_token/internal' || JSON.parse(body).app_id !== env.HITCH_FEISHU_APP_ID) { res.writeHead(400).end(); return }
    count++
    res.end(JSON.stringify({ code: count === 1 ? 999 : 0, expire: 3600, tenant_access_token: 'fixture-' + count }))
  })
  const client = new FeishuClient({ ...loadConfig(env), apiBaseUrl }, () => clock)
  await expect(client.getTenantAccessToken()).rejects.toThrow('999')
  expect(await Promise.all(Array.from({ length: 4 }, () => client.getTenantAccessToken()))).toEqual(Array(4).fill('fixture-2'))
  expect(await client.getTenantAccessToken()).toBe('fixture-2')
  clock += 3540000
  expect(await client.getTenantAccessToken()).toBe('fixture-3')
})
it('delivers pending approval once and resumes SSE after its acknowledged sequence', async () => {
  const f = await fixture()
  await vi.waitFor(() => expect(f.streams).toHaveLength(1))
  const frame = 'id: 7\nevent: approval_requested\ndata: ' + JSON.stringify({ seq: 7, task_id: null, run_id: null,
    event_type: 'approval_requested', payload_json: '{"approval_id":"approval"}', created_at: 10 }) + '\n\n'
  f.streams[0]!.res.write(frame.slice(0, 20))
  f.streams[0]!.res.end(frame.slice(20))
  await vi.waitFor(() => expect(f.streams).toHaveLength(2), { timeout: 3000 })
  expect(f.streams[1]).toMatchObject({ path: '/api/events/stream?afterSeq=7', cursor: '7' })
  f.streams[1]!.res.end(frame)
  await vi.waitFor(() => expect(f.streams).toHaveLength(3), { timeout: 3000 })
  expect(f.deliveries).toHaveLength(1)
  const sent = JSON.parse(f.deliveries[0]!.body)
  expect(sent).toMatchObject({ receive_id: 'room', msg_type: 'interactive' })
  for (const value of ['检查任务','main_agent_tool','task_id: 无','read','approved','rejected','decision_note']) expect(sent.content).toContain(value)
})
it('authenticates card actions, records both decision note inputs and renders terminal states', async () => {
  const f = await fixture({ encryptKey: key, users: ['person'], chats: ['room'] })
  const action = (decision: string, fields: object = {}, user = 'person', chat = 'room') => ({
    header: { token, event_type: 'card.action.trigger' }, event: { context: { open_chat_id: chat }, operator: { open_id: user },
      action: { value: { approval_id: 'approval', decision }, ...fields } },
  })
  const send = (data: object) => { const b = encrypted(data); return f.post(b, signed(b), 'card-actions') }
  expect((await f.post(JSON.stringify(action('approved')), {}, 'card-actions')).status).toBe(403)
  expect((await send(action('approved', {}, 'other'))).status).toBe(403)
  expect((await send(action('approved', {}, 'person', 'other'))).status).toBe(403)
  expect((await send(action('unknown'))).status).toBe(400)
  expect(f.decisions).toHaveLength(0)
  expect(await (await send(action('approved'))).text()).toContain('已批准')
  for (const fields of [{ form_value: { decision_note: '缺少证据' } }, { input_value: '缺少证据' }])
    expect(await (await send(action('rejected', fields))).text()).toContain('缺少证据')
  expect(f.decisions.map(d => JSON.parse(d))).toEqual([
    { status: 'approved', decided_via: 'feishu' }, ...Array(2).fill({ status: 'rejected', decision_note: '缺少证据', decided_via: 'feishu' }),
  ])
  f.state.decideStatus = 409
  expect(await (await send(action('approved'))).text()).toContain('审批已处理')
  f.state.decideStatus = 404
  expect(await (await send(action('approved'))).text()).toContain('已失效')
})

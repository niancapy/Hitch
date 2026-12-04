import { closeSync, writeSync } from 'node:fs'
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'

const send = fields => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
const sessionId = String(process.pid)
let promptId
let initialized = false
for await (const line of createInterface({ input: process.stdin })) {
  const { jsonrpc, id, method, params, result, error } = JSON.parse(line)
  assert.equal(jsonrpc, '2.0')
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1)
    initialized = true
    send({ id, result: { protocolVersion: Number(process.env.HITCH_TEST_VERSION ?? 1), agentCapabilities: {} } })
  } else if (method === 'session/new') {
    assert.ok(initialized)
    assert.equal(params.cwd, process.env.HITCH_TEST_CWD)
    assert.deepEqual(params.mcpServers, JSON.parse(process.env.HITCH_TEST_SERVERS ?? '[]'))
    send({ id, result: { sessionId } })
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId, sessionId)
    const [{ type, text }] = params.prompt
    assert.equal(type, 'text')
    promptId = id
    if (text === 'crash') {
      process.stderr.write('mock diagnostic\n')
      process.exit(17)
    }
    if (text.startsWith('notify:')) {
      send({ method: 'session/update', params: { sessionId, update: JSON.parse(text.slice(7)) } })
      send({ id, result: { stopReason: 'end_turn' } })
      continue
    }
    if (text === 'missing-content') {
      send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk' } } })
      await new Promise(resolve => setImmediate(resolve))
      send({ id, result: { stopReason: 'end_turn' } })
      continue
    }
    if (text === 'invalid') writeSync(1, '{oops}\n')
    if (text === 'bad-envelope') send({ id, error: 'oops' })
    if (text === 'eof') {
      if (process.platform === 'win32') process.stdout._handle.close()
      else closeSync(1)
    }
    if (text === 'hang') {
      process.on('SIGTERM', () => {})
      setInterval(() => {}, 10000)
    }
    if (text !== 'turn' && text !== 'hang') continue
    const update = { sessionUpdate: 'agent_message_chunk', _meta: { sequence: 1 }, content: { type: 'text', text: '你好' } }
    const frame = Buffer.from(JSON.stringify({ jsonrpc, method: 'session/update', params: { sessionId, update } }) + '\n')
    const split = frame.indexOf('你') + 1
    writeSync(1, frame.subarray(0, split))
    await new Promise(resolve => setTimeout(resolve, 5))
    writeSync(1, frame.subarray(split))
    if (text === 'hang') continue
    send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
      toolCall: { toolCallId: 'tool' }, options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' }
      ] } })
  } else {
    assert.equal(id, 'permission')
    if (error) {
      assert.equal(error.code, -32603)
      send({ id: promptId, error })
    } else {
      const { outcome, optionId } = result.outcome
      if (outcome === 'cancelled') {
        send({ id: promptId, result: { stopReason: 'cancelled', usage: {} } })
        continue
      }
      assert.equal(outcome, 'selected')
      assert.ok(['yes', 'no'].includes(optionId))
      send({ id: promptId, result: { stopReason: optionId === 'yes' ? 'end_turn' : 'refusal' } })
    }
  }
}

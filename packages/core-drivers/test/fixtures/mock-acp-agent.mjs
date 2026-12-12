import { closeSync, writeSync } from 'node:fs'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'

const send = fields => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
let sessionId
const loadSession = process.env.HITCH_TEST_LOAD === '1'
const metadata = loadSession ? {
  models: { currentModelId: 'small', availableModels: [{ modelId: 'big', name: 'Big' }] },
  modes: { currentModeId: 'ask', availableModes: [{ id: 'edit', name: 'Edit' }] },
} : {}
let promptId
let turn
const cancellations = new Set()
let initialized = false
for await (const line of createInterface({ input: process.stdin })) {
  const { jsonrpc, id, method, params, result, error } = JSON.parse(line)
  assert.equal(jsonrpc, '2.0')
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 1)
    initialized = true
    send({ id, result: { protocolVersion: Number(process.env.HITCH_TEST_VERSION ?? 1), agentCapabilities: { loadSession } } })
  } else if (method === 'session/new' || method === 'session/load') {
    assert.ok(initialized)
    assert.equal(params.cwd, process.env.HITCH_TEST_CWD)
    assert.deepEqual(params.mcpServers, JSON.parse(process.env.HITCH_TEST_SERVERS ?? '[]'))
    if (method === 'session/load') {
      assert.ok(loadSession && params.sessionId)
      sessionId = params.sessionId
      send({ id, result: metadata })
    } else {
      assert.equal(params.sessionId, undefined)
      sessionId = String(process.pid)
      send({ id, result: { sessionId, ...metadata } })
    }
  } else if (method === 'session/set_model' || method === 'session/set_mode') {
    assert.equal(params.sessionId, sessionId)
    const target = method === 'session/set_model' ? params.modelId : params.modeId
    assert.ok(target)
    if (target === 'bad') send({ id, error: { code: -32602, message: 'unsupported' } })
    else send({ id, result: {} })
  } else if (method === 'session/cancel') {
    assert.equal(id, undefined)
    assert.deepEqual(params, { sessionId })
    if (turn === 'hang') continue
    if (turn === 'cancel') send({ id: promptId, result: { stopReason: 'cancelled' } })
    else {
      cancellations.add('permission').add('late')
      send({ id: 'late', method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'late' }, options: [] } })
    }
  } else if (method === 'session/prompt') {
    assert.equal(params.sessionId, sessionId)
    const [{ type, text }] = params.prompt
    assert.equal(type, 'text')
    promptId = id
    turn = text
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
    if (text === 'eof') closeSync(1)
    let descendant
    if (text === 'hang') {
      process.on('SIGTERM', () => {})
      setInterval(() => {}, 10000)
      descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { stdio: 'ignore', windowsHide: true }).pid
    }
    if (!['turn', 'hang', 'cancel'].includes(text)) continue
    const update = { sessionUpdate: 'agent_message_chunk', _meta: { sequence: 1 }, descendant, content: { type: 'text', text: '你好' } }
    const frame = Buffer.from(JSON.stringify({ jsonrpc, method: 'session/update', params: { sessionId, update } }) + '\n')
    const split = frame.indexOf('你') + 1
    writeSync(1, frame.subarray(0, split))
    await new Promise(resolve => setTimeout(resolve, 5))
    writeSync(1, frame.subarray(split))
    if (text !== 'turn') continue
    send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
      toolCall: { toolCallId: 'tool' }, options: [
        { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' }
      ] } })
  } else if (cancellations.size) {
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } })
    assert.ok(cancellations.delete(id))
    if (cancellations.size) continue
    send({ id: promptId, result: { stopReason: 'cancelled' } })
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

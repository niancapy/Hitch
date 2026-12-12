import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getEventListeners } from 'node:events'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AcpSessionDriver } from '../src/acp-driver.js'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

let cwd: string
beforeEach(async () => { cwd = await mkdtemp(join(tmpdir(), 'hitch-acp-')) })
const driver = (preset: 'codex' | 'antigravity' = 'codex', load = false) => new AcpSessionDriver(preset, {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url))],
  env: { HITCH_TEST_CWD: cwd, HITCH_TEST_LOAD: load ? '1' : '0' },
})
let acp: AcpSessionDriver
async function session() {
  acp = driver()
  await acp.start()
  return Number(await acp.createSession({ cwd }))
}
afterEach(async () => {
  try { await acp?.close() } finally { await rm(cwd, { recursive: true, force: true }) }
})

it.each(['stream', 'permission'])('aborts during %s without losing the session or waiting for permissions', async phase => {
  const pid = await session()
  const controller = new AbortController()
  const reason = new Error('stop')
  const decision = vi.fn(() => {
    controller.abort(reason)
    return new Promise<null>(() => {})
  })
  await expect(acp.prompt(phase === 'stream' ? 'cancel' : 'turn', {
    signal: controller.signal, onPermission: decision,
    onUpdate() { if (phase === 'stream') controller.abort(reason) },
  })).rejects.toMatchObject({ message: 'ACP request aborted', cause: reason })
  expect(decision).toHaveBeenCalledTimes(phase === 'permission' ? 1 : 0)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  await expect(acp.prompt('turn', { onPermission: () => 'yes' })).resolves.toMatchObject({ stopReason: 'end_turn' })
  expect(acp.getSessionState().sessionId).toBe(String(pid))
  process.kill(pid, 0)
})

it.each(['initialize', 'session/new'])('closes the driver on abort during %s', async method => {
  acp = driver()
  const controller = new AbortController()
  const { signal } = controller
  if (method === 'session/new') await acp.start()
  const request = method === 'initialize' ? acp.start({ signal }) : acp.createSession({ cwd, signal })
  controller.abort()
  await expect(request).rejects.toThrow('ACP request aborted')
  await expect(acp.start()).rejects.toThrow(/closed/i)
  expect(getEventListeners(signal, 'abort')).toHaveLength(0)
})

it('falls back to new only when load is unavailable and validates grace periods', async () => {
  acp = driver()
  const options = { cwd, sessionId: 'saved' }
  await expect(acp.loadSession(options)).rejects.toThrow(/start/i)
  await acp.start()
  await expect(acp.loadSession(options)).rejects.toThrow(/support/i)
  await expect(acp.loadOrCreateSession(options)).resolves.not.toBe('saved')
  for (const cancelGraceMs of [0, -1, 1.5]) await expect(acp.prompt('turn', { cancelGraceMs })).rejects.toThrow()
  await acp.setModel('big')
  expect(acp.getSessionState().models?.currentModelId).toBe('big')
})

it('loads and switches session settings without leaking snapshots or caching failures', async () => {
  acp = driver('codex', true)
  await acp.start()
  expect(acp.getCapabilities().loadSession).toBe(true)
  Object.assign(acp.getCapabilities(), { loadSession: false })
  await expect(acp.setMode('edit')).rejects.toThrow(/session/i)
  await expect(acp.loadSession({ cwd: '.', sessionId: 'saved' })).rejects.toThrow(/absolute/)
  await expect(acp.loadSession({ cwd, sessionId: ' ' })).rejects.toThrow()
  await acp.loadOrCreateSession({ cwd })
  expect(acp.getSessionState().models?.currentModelId).toBe('small')
  await expect(acp.loadOrCreateSession({ cwd, sessionId: 'saved' })).resolves.toBe('saved')
  const snapshot = acp.getSessionState()
  expect(snapshot.modes?.currentModeId).toBe('ask')
  snapshot.models!.availableModels.length = 0
  await expect(acp.setModel(' ')).rejects.toThrow()
  await expect(acp.setMode('')).rejects.toThrow()
  await acp.setModel('big')
  await acp.setMode('edit')
  await expect(acp.setModel('bad')).rejects.toThrow('unsupported')
  expect(acp.getSessionState()).toMatchObject({ sessionId: 'saved',
    models: { currentModelId: 'big', availableModels: [{ modelId: 'big' }] }, modes: { currentModeId: 'edit' } })
  expect(snapshot.models?.currentModelId).toBe('small')
})

it.each([['yes', 'end_turn'], ['no', 'refusal']])('streams split UTF-8 and selects %s', async (optionId, stopReason) => {
  await session()
  const updates: unknown[] = []
  await expect(acp.prompt('turn', {
    onUpdate: update => updates.push(update),
    onPermission: ({ options }) => {
      expect(options.map(option => option.optionId)).toEqual(['yes', 'no'])
      return optionId!
    },
  })).resolves.toMatchObject({ stopReason })
  expect(updates).toEqual([{ sessionUpdate: 'agent_message_chunk', _meta: { sequence: 1 }, content: { type: 'text', text: '你好' } }])
})

it('returns an RPC error when the permission handler throws', async () => {
  await session()
  await expect(acp.prompt('turn', { onPermission() { throw new Error('decision failed') } }))
    .rejects.toThrow('decision failed')
})

it.each([['crash', /17.*mock diagnostic/s], ['invalid', /JSON/i], ['bad-envelope', /invalid/i]] as const)(
  'rejects the pending prompt on %s and reaps the child', async (mode, message) => {
    const pid = await session()
    await expect(acp.prompt(mode)).rejects.toThrow(message)
    await acp.close()
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
  })

// Windows does not deliver parent stdout EOF when a live child closes its own stdout handle;
// crash, protocol errors, timeout/abort/close and exited-launcher cover Windows ACP cleanup.
it.skipIf(process.platform === 'win32')('rejects the pending prompt on eof and reaps the child', async () => {
  const pid = await session()
  await expect(acp.prompt('eof')).rejects.toThrow(/stdout/i)
  await acp.close()
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
})

it.each(['timeout', 'abort', 'close'])('clears timers, listeners and a TERM-resistant agent on %s', async mode => {
  const pid = await session()
  const controller = new AbortController()
  let descendant: number | undefined
  let abortedAt = 0
  const prompt = acp.prompt('hang', {
    signal: controller.signal, timeoutMs: mode === 'timeout' ? 100 : 10000, cancelGraceMs: 80,
    onUpdate(update) {
      if (typeof update.descendant === 'number') descendant = update.descendant
      if (mode === 'abort') { abortedAt = Date.now(); controller.abort() }
      if (mode === 'close') void acp.close()
    },
  })
  await expect(prompt).rejects.toThrow(/timed out|abort|closed/i)
  if (mode === 'abort') {
    expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(70)
    expect(descendant).toBeDefined()
    await vi.waitFor(() => expect(() => process.kill(descendant!, 0)).toThrow(/ESRCH/))
  }
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  await Promise.all([acp.close(), acp.close()])
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
})

it('reports lifecycle and spawn errors', async () => {
  acp = driver()
  await expect(acp.createSession({ cwd })).rejects.toThrow(/start/i)
  await acp.start()
  expect(spawn).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ windowsHide: true }))
  await expect(acp.prompt('turn')).rejects.toThrow(/session/i)
  await acp.close()
  await expect(acp.start()).rejects.toThrow(/closed/i)
  acp = new AcpSessionDriver({ command: 'nonexistent-hitch-test-acp' })
  await expect(acp.start()).rejects.toThrow(/ENOENT/)
})

it('cancels unanswered permissions and rejects IDs outside the offer', async () => {
  await session()
  await expect(acp.prompt('turn')).resolves.toMatchObject({ stopReason: 'cancelled', usage: {} })
  await expect(acp.prompt('turn', { onPermission: () => 'missing' })).rejects.toThrow(/Unknown permission/)
})

it('validates the handshake version', async () => {
  acp = new AcpSessionDriver({ command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url))],
    env: { HITCH_TEST_VERSION: '2' } })
  await expect(acp.start()).rejects.toThrow()
})

it('converts configured MCP servers and accepts the raw ACP list', async () => {
  const raw = [{ name: 'stdio', command: 'example', args: [], env: [{ name: 'A', value: 'b' }] },
    { name: 'web', type: 'http' as const, url: 'https://example.invalid', headers: [] }]
  acp = new AcpSessionDriver({ command: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url))],
    env: { HITCH_TEST_CWD: cwd, HITCH_TEST_SERVERS: JSON.stringify(raw) } })
  await acp.start()
  await expect(acp.createSession({ cwd: '.' })).rejects.toThrow(/absolute/)
  await acp.createSession({ cwd, mcpServers: raw })
  await acp.createSession({ cwd, mcpServers: {
    stdio: { transport: 'stdio', command: 'example', env: { A: 'b' }, scope: ['squad'], acp_passthrough: true },
    web: { transport: 'streamable_http', url: 'https://example.invalid', scope: ['squad'], acp_passthrough: true },
  } })
  const pending = acp.prompt('turn')
  await expect(acp.prompt('turn')).rejects.toThrow(/in progress/)
  await pending
})

it('rejects unenforceable tool filters before sending session/new', async () => {
  acp = driver()
  await acp.start()
  const scope = ['squad' as const]
  for (const server of [
    { transport: 'stdio' as const, command: 'mock', tool_filter: { allow: [] } },
    { transport: 'streamable_http' as const, url: 'https://example.invalid', tool_filter: { deny: ['edit'] } },
  ]) {
    await expect(acp.createSession({ cwd, mcpServers: {
      limited: { ...server, scope, acp_passthrough: true },
    } })).rejects.toThrow(/tool_filter.*limited/)
  }
  // The mock accepts only an empty server list and is still available for this request.
  await expect(acp.createSession({ cwd })).resolves.toBeTruthy()
})

it('rejects incomplete message chunks before calling onUpdate', async () => {
  await session()
  const updates: unknown[] = []
  await expect(acp.prompt('missing-content', { onUpdate: update => updates.push(update) })).rejects.toThrow(/content/)
  expect(updates).toEqual([])
})

const configUpdate = (option: object) => ({
  sessionUpdate: 'config_option_update', configOptions: [{ id: 'setting', name: 'Setting', ...option }],
})
it.each([
  [configUpdate({ type: 'select', options: [] }), /currentValue/],
  [configUpdate({ type: 'select', currentValue: 'a' }), /options/],
  [configUpdate({ type: 'boolean' }), /currentValue/],
  [configUpdate({ type: 'boolean', currentValue: 'false' }), /currentValue/],
  [{ sessionUpdate: 'plan_removed' }, /planId/],
  [{ sessionUpdate: 'plan_removed', planId: '' }, /planId/],
] as const)('rejects invalid update %j before dispatch', async (update, field) => {
  await session()
  const updates: unknown[] = []
  await expect(acp.prompt('notify:' + JSON.stringify(update), { onUpdate: u => updates.push(u) })).rejects.toThrow(field)
  expect(updates).toEqual([])
})

it('delivers rich updates with extensions intact', async () => {
  await session()
  const choice = { value: 'a', name: 'A', _meta: { rank: 1 } }
  const notifications = [
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
    { sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Read', kind: 'read' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' },
    configUpdate({ type: 'select', currentValue: 'a', options: [choice] }),
    configUpdate({ type: 'select', currentValue: 'a', options: [{ group: 'modes', name: 'Modes', options: [choice] }] }),
    configUpdate({ type: 'boolean', currentValue: false, _meta: { source: 'mock' } }),
    { sessionUpdate: 'plan_removed', planId: 'plan-1', _meta: { sequence: 2 } },
  ]
  const updates: unknown[] = []
  for (const update of notifications) {
    await acp.prompt('notify:' + JSON.stringify(update), { onUpdate: u => updates.push(u) })
  }
  expect(updates).toEqual(notifications)
})

it.each(['antigravity', 'codex'] as const)('opens a mock %s session and reaps its process', async preset => {
  acp = driver(preset)
  await acp.start()
  const pid = Number(await acp.createSession({ cwd }))
  await expect(acp.prompt('turn', { onPermission: () => 'yes' })).resolves.toMatchObject({ stopReason: 'end_turn' })
  await acp.close()
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
})

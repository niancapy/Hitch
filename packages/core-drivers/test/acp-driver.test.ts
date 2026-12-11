import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { getEventListeners } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { AcpSessionDriver } from '../src/acp-driver.js'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const driver = (preset: 'codex' | 'antigravity' = 'codex') => new AcpSessionDriver(preset, {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url))],
  env: { HITCH_TEST_CWD: tmpdir() },
})
let acp: AcpSessionDriver
async function session() {
  acp = driver()
  await acp.start()
  return Number(await acp.createSession({ cwd: tmpdir() }))
}
afterEach(async () => { await acp?.close() })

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
  const prompt = acp.prompt('hang', {
    signal: controller.signal, timeoutMs: mode === 'timeout' ? 100 : 10000,
    onUpdate() {
      if (mode === 'abort') controller.abort()
      if (mode === 'close') void acp.close()
    },
  })
  await expect(prompt).rejects.toThrow(/timed out|abort|closed/i)
  expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  await Promise.all([acp.close(), acp.close()])
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
})

it('reports lifecycle and spawn errors', async () => {
  acp = driver()
  await expect(acp.createSession({ cwd: tmpdir() })).rejects.toThrow(/start/i)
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
    env: { HITCH_TEST_CWD: tmpdir(), HITCH_TEST_SERVERS: JSON.stringify(raw) } })
  await acp.start()
  await expect(acp.createSession({ cwd: '.' })).rejects.toThrow(/absolute/)
  const cwd = tmpdir()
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
    await expect(acp.createSession({ cwd: tmpdir(), mcpServers: {
      limited: { ...server, scope, acp_passthrough: true },
    } })).rejects.toThrow(/tool_filter.*limited/)
  }
  // The mock accepts only an empty server list and is still available for this request.
  await expect(acp.createSession({ cwd: tmpdir() })).resolves.toBeTruthy()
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

it('delivers valid config and plan removal updates with extensions intact', async () => {
  await session()
  const choice = { value: 'a', name: 'A', _meta: { rank: 1 } }
  const notifications = [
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
  const pid = Number(await acp.createSession({ cwd: tmpdir() }))
  await expect(acp.prompt('turn', { onPermission: () => 'yes' })).resolves.toMatchObject({ stopReason: 'end_turn' })
  await acp.close()
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
})

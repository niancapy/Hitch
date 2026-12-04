import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { getEventListeners } from 'node:events'
import { afterEach, expect, it } from 'vitest'
import { ACP_PRESETS, AcpSessionDriver } from '../src/acp-driver.js'

const driver = () => new AcpSessionDriver({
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

it('exposes ACP adapter commands and validates custom presets', () => {
  expect(ACP_PRESETS).toEqual({
    'claude-code': { command: 'claude-agent-acp' },
    codex: { command: 'codex-acp' },
    dsh: { command: 'dsh', args: ['--profile', 'acp'] },
  })
  expect(() => new AcpSessionDriver({ command: '' })).toThrow()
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
  expect(updates).toEqual([{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好' } }])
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
// crash, protocol errors and timeout/abort/close cover Windows ACP cleanup (see HITCH-011).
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
  await expect(acp.prompt('turn')).rejects.toThrow(/session/i)
  await acp.close()
  await expect(acp.start()).rejects.toThrow(/closed/i)
  acp = new AcpSessionDriver({ command: 'nonexistent-hitch-test-acp' })
  await expect(acp.start()).rejects.toThrow(/ENOENT/)
})

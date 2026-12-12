import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it } from 'vitest'
import { HerdrSessionDriver, detectHerdrCli } from '../src/index.js'

let root: string
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

it('disables Windows by default and diagnoses a missing binary', () => {
  expect(detectHerdrCli({}, { platform: 'win32' })).toMatchObject({ available: false, reason: expect.stringContaining('HITCH_ENABLE_WINDOWS_HERDR') })
  expect(detectHerdrCli({ PATH: '' }, { platform: 'linux' })).toMatchObject({ available: false, resolvedPath: null })
})

it('isolates hc arguments, monitors transitions, reads deltas and kills the named terminal', async () => {
  root = mkdtempSync(join(tmpdir(), 'hitch hc-'))
  const states: string[] = []
  const driver = new HerdrSessionDriver({ sessionId: 'one', cli: { command: 'sample', args: ['two words', 'x & y'] },
    env: { HITCH_HERDR_COMMAND: process.execPath, HITCH_ENABLE_WINDOWS_HERDR: '1' },
    hcArgs: [fileURLToPath(new URL('./mock-hc.mjs', import.meta.url)), root], onAttention: state => states.push(state) })
  await driver.start()
  try {
    await driver.createSession({ cwd: root })
    expect(driver.getAttachCommand()).toBe('hc attach hitch-one')
    for (const state of ['working', 'blocked', 'blocked', 'done', 'idle']) {
      writeFileSync(join(root, 'status'), state)
      expect(await driver.status()).toBe(state)
    }
    expect(states).toEqual(['working', 'blocked', 'done', 'idle'])
    await driver.send('first')
    expect(await driver.read()).toBe('first')
    expect(await driver.read()).toBe('')
    const received: unknown[] = []
    await driver.prompt('next & last', { onUpdate: update => received.push(update.content) })
    expect(received).toEqual([{ type: 'text', text: 'next & last' }])
  } finally { await driver.close() }
  expect(existsSync(join(root, 'screen'))).toBe(false)
  const calls = readFileSync(join(root, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  expect(calls[0]).toEqual(['run', '--name', 'hitch-one', '--cwd', root, '--bg', '--', 'sample', 'two words', 'x & y'])
  expect(calls.at(-1)).toEqual(['kill', 'hitch-one'])
})

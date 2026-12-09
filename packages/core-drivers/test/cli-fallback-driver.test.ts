import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { CliFallbackSessionDriver } from '../src/index.js'

const directories: string[] = []
function fixture() {
  const cwd = mkdtempSync(path.join(tmpdir(), 'hitch-cli-fallback-'))
  directories.push(cwd)
  return cwd
}
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

it('streams output and passes prompt text through stdin unchanged', async () => {
  const cwd = fixture()
  const prompt = `metacharacters & | < > ^ % ! "\r\n\0 and spaces`
  const driver = new CliFallbackSessionDriver({ command: process.execPath, args: ['-e',
    "let input=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk); process.stdin.on('end', () => process.stdout.write(input))"] })
  await driver.start()
  expect(await driver.createSession({ cwd })).toBeTruthy()
  const chunks: string[] = []
  await expect(driver.prompt(prompt, { onUpdate: update => {
    if (update.sessionUpdate === 'agent_message_chunk' && typeof update.content === 'object' && update.content !== null
      && 'text' in update.content && typeof update.content.text === 'string') chunks.push(update.content.text)
  } }))
    .resolves.toEqual({ stopReason: 'end_turn' })
  expect(chunks.join('')).toBe(prompt)
  await driver.close()
  await driver.close()
  await expect(driver.createSession({ cwd })).rejects.toThrow('closed')
})

it('reports nonzero exits, missing executables, timeout and cancellation', async () => {
  const cwd = fixture()
  const failed = new CliFallbackSessionDriver({ command: process.execPath, args: ['-e', "console.error('fixture failure'); process.exit(7)"] })
  await failed.start()
  await failed.createSession({ cwd })
  await expect(failed.prompt('text')).rejects.toThrow(/exited with code 7: fixture failure/)
  await failed.close()

  const missing = new CliFallbackSessionDriver({ command: path.join(cwd, 'missing-executable') })
  await expect(missing.start()).rejects.toThrow(/ENOENT.*missing-executable/)

  const slow = new CliFallbackSessionDriver({ command: process.execPath, args: ['-e', 'process.stdin.resume()'] })
  await slow.start()
  await slow.createSession({ cwd })
  await expect(slow.prompt('text', { timeoutMs: 30 })).rejects.toThrow(/timed out/)
  await slow.close()

  const cancelled = new CliFallbackSessionDriver({ command: process.execPath, args: ['-e', 'process.stdin.resume()'] })
  await cancelled.start()
  await cancelled.createSession({ cwd })
  const controller = new AbortController()
  const pending = cancelled.prompt('text', { signal: controller.signal })
  controller.abort()
  await expect(pending).rejects.toThrow(/cancelled/)
  await cancelled.close()
})

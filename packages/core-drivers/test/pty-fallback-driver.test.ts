import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { it, expect, vi } from 'vitest'
import { PtyFallbackDriver } from '../src/pty-fallback-driver.js'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

const driver = new PtyFallbackDriver()
const base = { cwd: tmpdir(), command: process.execPath }
it('streams both pipes, closes stdin and reports bounded output and exit status', async () => {
  const chunks: string[] = []
  const result = await driver.run({ ...base, stdin: 'input', maxOutputChars: 3,
    args: ['-e', "process.stdin.pipe(process.stdout); console.error('error'); process.exitCode = 9"],
    onOutput: ({ stream, chunk }) => chunks.push(stream + ':' + chunk) })
  expect(spawn).toHaveBeenLastCalledWith(expect.any(String), expect.any(Array), expect.objectContaining({ windowsHide: true }))
  expect(result).toMatchObject({ ok: false, exitCode: 9, stdout: 'inp', stderr: 'err', truncated: true })
  expect(chunks.sort()).toEqual(['stderr:error\n', 'stdout:input'])
  expect(await driver.run({ ...base, args: ['-e', 'process.stdin.resume()'] })).toMatchObject({ ok: true })
})

it.each(['timeout', 'abort'])('reaps TERM-resistant descendants on %s', async mode => {
  const controller = new AbortController()
  let output = ''
  const args = ['-e', `process.on('SIGTERM', () => {});
    const child = require('node:child_process').spawn(process.execPath, ['-e',
      "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000)"], {stdio:'inherit'});
    console.log(process.pid)`]
  const result = await driver.run({ ...base, args, signal: controller.signal,
    timeoutMs: mode === 'timeout' ? 700 : 5000, onOutput({ chunk }) {
      output += chunk
      if (mode === 'abort' && output.split('\n').length === 3) controller.abort()
    } })
  expect(result).toMatchObject({ timedOut: mode === 'timeout', aborted: mode === 'abort', signal: 'SIGKILL' })
  const pids = result.stdout.trim().split(/\s+/).map(Number)
  expect(pids).toHaveLength(2)
  for (const pid of pids) await expect.poll(() => {
    try { process.kill(pid, 0); return true }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
  }).toBe(false)
})

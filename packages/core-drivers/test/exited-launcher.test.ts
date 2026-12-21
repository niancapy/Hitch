import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AcpSessionDriver, PtyFallbackDriver } from '../src/index.js'

const fixture = fileURLToPath(new URL('./fixtures/exited-launcher.mjs', import.meta.url))
let cwd: string
let pidFile: string
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'hitch-launcher-'))
  pidFile = join(cwd, 'pids')
})
afterEach(async () => {
  try {
    // Reclaim the bounded fixture if an assertion failed before driver cleanup.
    const pids = await readFile(pidFile, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    for (const pid of pids?.split(' ').map(Number) ?? []) {
      try { process.kill(pid, 'SIGKILL') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }
  } finally { await rm(cwd, { recursive: true, force: true }) }
})

async function pids() {
  const [root, child] = (await readFile(pidFile, 'utf8')).split(' ').map(Number)
  return { root: root!, child: child! }
}
const gone = (pid: number) => expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }))

it.each(['timeout', 'abort'])('reaps an inherited pipe holder after launcher exit on PTY %s', async mode => {
  const controller = new AbortController()
  const run = new PtyFallbackDriver().run({ command: process.execPath, args: [fixture, pidFile], cwd,
    timeoutMs: mode === 'timeout' ? 1500 : 8000, signal: controller.signal })
  try {
    const { root, child } = await vi.waitFor(pids)
    await vi.waitFor(() => gone(root))
    await new Promise<void>(resolve => setImmediate(resolve))
    process.kill(child, 0)
    if (mode === 'abort') controller.abort()
    const result = await run
    expect(result).toMatchObject({ timedOut: mode === 'timeout', aborted: mode === 'abort', exitCode: 0 })
    expect(result.durationMs).toBeLessThan(3500)
    await vi.waitFor(() => gone(child))
  } finally { controller.abort(); await run }
})

it('closes ACP after its launcher exits with a descendant holding both pipes', async () => {
  const acp = new AcpSessionDriver({ command: process.execPath, args: [fixture, pidFile, 'acp'] })
  try {
    await acp.start()
    await acp.createSession({ cwd })
    const { root, child } = await pids()
    process.kill(child, 0)
    await expect(acp.prompt('exit')).rejects.toThrow(/ACP exited \(0\)/)
    await vi.waitFor(() => gone(root))
    await acp.close()
    await vi.waitFor(() => gone(child))
  } finally { await acp.close() }
})

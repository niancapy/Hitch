import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { alive } from './service.js'
import { loadUpdate } from './update.js'

async function main() {
  const desktop = import.meta.dirname
  const root = dirname(desktop)
  const parent = process.ppid
  const update = await loadUpdate(join(root, 'server'), 'desktop')
  console.log(JSON.stringify(update.info))
  if (!update.info.available) return

  const input = createInterface({ input: process.stdin })
  const answers = input[Symbol.asyncIterator]()
  try {
    if ((await answers.next()).value !== 'download') return
    const work = await mkdtemp(join(tmpdir(), 'hitch-update-'))
    try {
      const setup = await update.download(work)
      if (process.stdin.readableEnded) return
      console.log('ready')
      if ((await answers.next()).value !== 'install') return

      // Windows locks Hitch.exe until the original window and its process have exited.
      const deadline = Date.now() + 30000
      while (alive(parent)) {
        if (Date.now() >= deadline) throw new Error('等待 Hitch 桌面端退出超时')
        await delay(100)
      }
      const env = { ...process.env }
      try {
        await promisify(execFile)(setup, ['--silent', '--dir', root], { cwd: root, windowsHide: true, timeout: 300000 })
      } catch (error) {
        // The installer rolls back before returning a failure. Reopen the original desktop with the error.
        env.HITCH_DESKTOP_UPDATE_ERROR = error instanceof Error ? error.message : String(error)
      }
      const child = spawn(join(desktop, 'Hitch.exe'), [], { cwd: desktop, env, detached: true, stdio: 'ignore' })
      await once(child, 'spawn')
      child.unref()
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 3 })
    }
  } finally {
    input.close()
  }
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

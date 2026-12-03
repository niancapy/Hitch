import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from './client.js'

function alive(pid: number) {
  try { process.kill(pid, 0); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}
interface RecordFile { pid: number; port: number }
function record(path: string): RecordFile | undefined {
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  const value: RecordFile = JSON.parse(text)
  if (!Number.isSafeInteger(value.pid) || value.pid <= 1 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535)
    throw new Error('Invalid daemon.pid')
  return value
}

export async function service(action: string, root: string, mode: string, port: number, client: Client, token?: string,
  explicitUrl = false) {
  const dir = join(root, '.runtime')
  const path = join(dir, 'daemon.pid')
  const current = record(path)
  const local = (p: number) => new Client('http://127.0.0.1:' + p, token, 800)
  if (action === 'status') {
    const health = await (current && !explicitUrl ? local(current.port) : client).request<object>('/health')
    return { ...health, localPid: current && alive(current.pid) ? current.pid : null }
  }
  if (action === 'stop') {
    if (!current) throw new Error('Missing daemon.pid')
    if (alive(current.pid)) {
      const health = await local(current.port).request<{ pid: number }>('/health')
      if (health.pid !== current.pid) throw new Error('Daemon PID does not match health response')
      process.kill(current.pid, 'SIGTERM')
      const until = Date.now() + 10000
      while (alive(current.pid)) {
        // In a container an exited orphan may await reaping by PID 1.
        if (process.platform === 'linux') {
          try { if (/\) Z /.test(readFileSync('/proc/' + current.pid + '/stat', 'utf8'))) break }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error }
        }
        if (Date.now() >= until) throw new Error('Daemon shutdown timed out')
        await delay(50)
      }
    }
    unlinkSync(path)
    return { status: 'stopped' }
  }
  if (current) throw new Error('daemon.pid exists; run daemon stop before starting')
  mkdirSync(dir, { recursive: true })
  const fd = openSync(path, 'wx', 0o600)
  try {
    const log = openSync(join(dir, 'daemon.log'), 'a', 0o600)
    const child = (() => {
      try { return spawn(process.execPath, [join(root, 'packages/daemon/dist/cli.js')], {
        cwd: root, detached: true, stdio: ['ignore', log, log], env: { ...process.env,
          HITCH_MODE: mode, HITCH_PORT: String(port), HITCH_AUTH_TOKEN: token },
      }) } finally { closeSync(log) }
    })()
    const exited = new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', () => resolve())
    })
    try {
      writeFileSync(fd, JSON.stringify({ pid: child.pid, port }))
      const until = Date.now() + 10000
      while (Date.now() < until) {
        if (child.exitCode !== null || child.signalCode) throw new Error('Daemon exited during startup; see .runtime/daemon.log')
        let health: { pid: number } | undefined
        try { health = await local(port).request('/health') }
        catch (error) { if (!(error instanceof TypeError || error instanceof DOMException)) throw error }
        if (health?.pid === child.pid && health) {
          child.unref()
          return { status: 'started', pid: child.pid, mode, port }
        }
        await Promise.race([delay(100), exited])
      }
      throw new Error('Daemon startup timed out')
    } catch (error) {
      child.kill('SIGKILL')
      await exited
      throw error
    }
  } catch (error) { unlinkSync(path); throw error }
  finally { closeSync(fd) }
}

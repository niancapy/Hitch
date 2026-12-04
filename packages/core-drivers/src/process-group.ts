import { execFile, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

// taskkill must see the live leader to discover its descendants. Run it before
// closing stdin, which could allow the leader to exit on its own.
export async function killWindowsTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  try {
    await exec(join(process.env.SystemRoot!, 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'], { timeout: 5000, windowsHide: true })
  } catch (error) {
    // ERROR_NOT_FOUND from taskkill when the child exited concurrently.
    if (!(error instanceof Error && 'code' in error && error.code === 128)) throw error
    try { process.kill(child.pid, 0) } catch (probe) {
      if (probe instanceof Error && 'code' in probe && probe.code === 'ESRCH') return
      throw probe
    }
    throw error
  }
}

export function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
}

import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'

export function processGroup(command: string, args: readonly string[]) {
  if (process.platform !== 'win32') return { command, args }
  const helper = fileURLToPath(new URL('../dist/windows-job.exe', import.meta.url))
  const name = 'Local\\hitch-seed-' + randomUUID()
  const owner = spawn(helper, [name], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] })
  let stderr = ''
  owner.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096) })
  const closed = new Promise<void>((resolve, reject) => {
    owner.once('error', reject)
    owner.stdin.on('error', reject)
    owner.once('close', code => code === 0 ? resolve() : reject(new Error('Windows job cleanup failed: ' + stderr)))
  })
  // Startup failures may precede cleanup; its caller awaits the original rejection.
  void closed.catch(() => {})
  let stopping: Promise<void> | undefined
  const stop = (launcher: ChildProcess) => stopping ??= (async () => {
    // Prevent a launcher still waiting for the owner from joining after termination.
    if (launcher.pid && launcher.exitCode === null && launcher.signalCode === null) {
      const exited = new Promise<void>(resolve => launcher.once('exit', () => resolve()))
      launcher.kill('SIGKILL')
      await exited
    }
    owner.stdin.end()
    await closed
  })()
  return { command: helper, args: [name, command, ...args], stop }
}

export function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
}

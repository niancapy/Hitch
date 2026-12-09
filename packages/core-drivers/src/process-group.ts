import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolveExecutable } from './detect.js'

const batchMeta = /[\0\r\n&|<>^%!"]/u

export function resolveWindowsCommand(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  if (command.includes('\0') || /\.cmd$|\.bat$/iu.test(command) && batchMeta.test(command)) {
    throw new Error('Unsafe character in Windows batch command or argument')
  }
  const resolvedPath = resolveExecutable(command, env, { platform: 'win32' })
  if (!resolvedPath) throw new Error(`Executable not found: ${command}`)
  const extension = resolvedPath.slice(resolvedPath.lastIndexOf('.')).toLowerCase()
  if (extension !== '.cmd' && extension !== '.bat') return { command: resolvedPath, args: [...args] }
  if (batchMeta.test(resolvedPath) || args.some(argument => batchMeta.test(argument))) {
    throw new Error('Unsafe character in Windows batch command or argument')
  }
  const quote = (value: string) => /\s/u.test(value) ? `"${value}"` : value
  const commandLine = `"${quote(resolvedPath)} ${args.map(quote).join(' ')}"`
  return { command: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d', '/s', '/c', commandLine] }
}

export function processGroup(command: string, args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  if (process.platform !== 'win32') return { command, args }
  const target = resolveWindowsCommand(command, args, env)
  const helper = fileURLToPath(new URL('../dist/windows-job.exe', import.meta.url))
  const name = 'Local\\hitch-' + randomUUID()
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
  return { command: helper, args: [name, target.command, ...target.args], stop }
}

export function signalGroup(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, signal)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
}

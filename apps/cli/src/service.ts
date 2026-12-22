import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync,
  rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, isIPv6 } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from './client.js'

export function installedDataDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HITCH_DATA_DIR) return resolve(env.HITCH_DATA_DIR)
  if (process.platform === 'win32')
    return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Hitch')
  return join(env.XDG_DATA_HOME || join(env.HOME || homedir(), '.local', 'share'), 'hitch')
}

export function installedVaultDir(): string {
  return resolve(process.env.HITCH_VAULT_DIR || join(installedDataDir(), 'vault'))
}

function installedRuntimeDir() {
  return resolve(process.env.HITCH_RUNTIME_DIR || join(installedDataDir(), 'runtime'))
}

export function defaultServicePort(mode: string) {
  return mode === 'prod' ? 7420 : 7421
}

export function resolveServerDir(root: string): string | undefined {
  const configured = process.env.HITCH_SERVER_DIR
  if (configured) return resolve(configured)
  const candidates = [
    resolve(root),
    resolve(import.meta.dirname, '../../..'),
    resolve(import.meta.dirname, '../server'),
  ]
  return candidates.find(candidate => existsSync(join(candidate, 'packages/daemon/dist/cli.js')))
}

export function serviceUrl(port: number, host = process.env.HITCH_HOST ?? '127.0.0.1') {
  const address = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  return 'http://' + (isIPv6(address) ? '[' + address + ']' : address) + ':' + port
}

function discoverPort(mode: string, port: number, explicitMode: boolean) {
  return !explicitMode && process.env.HITCH_MODE === undefined &&
    process.env.HITCH_PORT === undefined && port === defaultServicePort(mode)
}

export async function ensureService(root: string, mode: string, port: number, token?: string, explicitMode = false): Promise<number> {
  const result = await service('ensure', root, mode, port, new Client(serviceUrl(port)), token, false, explicitMode)
  return (result as RecordFile).port
}

function installedVault(server: string) {
  const vault = installedVaultDir()
  if (existsSync(vault)) return vault
  mkdirSync(dirname(vault), { recursive: true, mode: 0o700 })
  // Publish a complete first copy, so a failed copy cannot leave a partial personal vault.
  const staging = mkdtempSync(vault + '.tmp-')
  try {
    cpSync(join(server, 'vault'), staging, { recursive: true })
    renameSync(staging, vault)
  } finally { rmSync(staging, { recursive: true, force: true }) }
  return vault
}

export function alive(pid: number) {
  try {
    process.kill(pid, 0)
    if (process.platform !== 'linux') return true
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8')
    return stat[stat.lastIndexOf(')') + 2] !== 'Z'
  }
  catch (error) { if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code!)) return false; throw error }
}
interface RecordFile { pid: number; port: number }
interface Health extends RecordFile {
  status: string
  pendingApprovals: number
  mode?: string
  instanceId?: string
  scheduler?: { active: number; queued: number }
}

async function checkPortFree(host: string, port: number) {
  const listener = createServer(socket => socket.destroy())
  listener.listen(port, host)
  await once(listener, 'listening')
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()))
}

async function probe(host: string, port: number, phase: 'initial' | 'retry' | 'startup' = 'initial'): Promise<Health | undefined> {
  const client = new Client(serviceUrl(port, host), undefined, 1000)
  let health: Health
  try {
    health = await client.request<Health>('/health')
  } catch (error) {
    const code = error instanceof TypeError && (error.cause as NodeJS.ErrnoException | undefined)?.code
    if (code === 'ECONNREFUSED') return
    const timeout = ((error instanceof DOMException || error instanceof Error) && error.name === 'TimeoutError') ||
      code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT'
    const loopback = host === 'localhost' || host === '::1' || /^127(?:\.\d+){3}$/.test(host)
    if (timeout && loopback) {
      // WSL may drop connections to idle ports. Never race a starting child for its socket.
      if (phase === 'startup') return
      await checkPortFree(host, port)
      return
    }
    // Windows can reset the first connection just after the old process exits.
    if (phase !== 'retry' && (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET')) {
      if (phase === 'startup') return
      await delay(100)
      return probe(host, port, 'retry')
    }
    throw new Error(`Cannot verify Hitch on ${host}:${port} (port occupied or unresponsive): ${error}`, { cause: error })
  }
  if (health?.status !== 'ok' || health.port !== port || !Number.isSafeInteger(health.pid) || health.pid < 1 ||
      !Number.isSafeInteger(health.pendingApprovals) || health.pendingApprovals < 0)
    throw new Error(`Port ${port} is occupied by a service without a valid Hitch /health response`)
  return health
}

function record(path: string): RecordFile | undefined {
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  const value: RecordFile = JSON.parse(text)
  if (!Number.isSafeInteger(value.pid) || value.pid <= 1 || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535)
    throw new Error('Invalid daemon.pid')
  return value
}

export async function inspectInstalledService(mode: string, port: number, explicitMode: boolean) {
  const current = record(join(installedRuntimeDir(), 'daemon.pid'))
  const target = current && discoverPort(mode, port, explicitMode) && alive(current.pid) ? current.port : port
  const health = await probe(process.env.HITCH_HOST ?? '127.0.0.1', target)
  if (!health) throw new Error(`No Hitch service listening on port ${target}`)
  if (current?.port === target && health.pid !== current.pid) throw new Error('Daemon PID does not match health response')
  return health
}

interface StopConditions { expectedPid?: number; expectedInstance?: string; requireIdle?: boolean }

export async function service(action: string, root: string, mode: string, port: number, client: Client, token?: string,
  explicitUrl = false, explicitMode = false, stop: StopConditions = {}) {
  if (action === 'status' && explicitUrl) {
    const health = await new Client(client.base.href).request<object>('/health')
    return { ...health, localPid: null }
  }
  const server = process.env.HITCH_SERVER_DIR
  const dir = server ? installedRuntimeDir() : join(root, '.runtime')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // SQLite releases the exclusive file lock even if the owning CLI exits abruptly.
  const { DatabaseSync } = await import('node:sqlite')
  const lock = new DatabaseSync(join(dir, 'daemon.lock'))
  try {
    const until = Date.now() + 30000
    for (;;) {
      try { lock.exec('BEGIN EXCLUSIVE'); break }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error
        if (Date.now() >= until) throw new Error('Timed out waiting for daemon lifecycle lock')
        await delay(50)
      }
    }
    const discover = !!server && action === 'ensure' && discoverPort(mode, port, explicitMode)
    return await lockedService(action, server ? resolve(server) : root, dir, mode, port, client, token, !!server, discover, stop)
  } finally { lock.close() }
}

async function lockedService(action: string, root: string, dir: string, mode: string, port: number, client: Client,
  token: string | undefined, installed: boolean, discover: boolean, stop: StopConditions) {
  const path = join(dir, 'daemon.pid')
  let current = record(path)
  const host = process.env.HITCH_HOST ?? '127.0.0.1'
  if (installed && (action === 'check-upgrade' || action === 'stop') && new Client(serviceUrl(port, host)).remote)
    throw new Error('Daemon maintenance requires a loopback host')
  if (current && !alive(current.pid)) {
    if (installed && action === 'stop') port = current.port
    unlinkSync(path)
    current = undefined
    if (!installed && action === 'stop') return { status: 'stopped' }
  }
  const local = (p: number) => new Client('http://127.0.0.1:' + p, undefined, 800)
  if (action === 'ensure' || (installed && action === 'start')) {
    const target = discover && current ? current.port : port
    const health = await probe(host, target)
    if (health) {
      if (action === 'start') throw new Error(`Hitch is already running on port ${port}`)
      if (installed && current?.port === target && current.pid !== health.pid)
        throw new Error('Daemon PID does not match health response')
      return { status: 'reused', pid: health.pid, port: target }
    }
  }
  if (action === 'status' || action === 'check-upgrade') {
    const target = current?.port ?? port
    const health = installed ? await probe(host, target) :
      await (current ? local(target) : new Client(client.base.href)).request<Health>('/health')
    if (!health) {
      if (current || action === 'status') throw new Error(`No Hitch service listening on port ${target}`)
      return { status: 'stopped', pid: null, localPid: null, port: target, mode, instanceId: null, pendingApprovals: 0,
        running: false, external: false, activeRuns: 0, queuedRuns: 0, busy: false }
    }
    if (current && health.pid !== current.pid) throw new Error('Daemon PID does not match health response')
    const status = { ...health, localPid: current?.pid ?? null }
    if (action === 'status') return status
    const { active: activeRuns, queued: queuedRuns } = health.scheduler ?? { active: 0, queued: 0 }
    if (!Number.isSafeInteger(activeRuns) || activeRuns < 0 || !Number.isSafeInteger(queuedRuns) || queuedRuns < 0)
      throw new Error('Invalid scheduler counts in Hitch /health response')
    return { ...status, mode: health.mode ?? null, instanceId: health.instanceId ?? null, running: true,
      external: !current, activeRuns, queuedRuns, busy: activeRuns > 0 || queuedRuns > 0 }
  }
  if (action === 'stop') {
    if (installed && !current) {
      if (await probe(host, port)) throw new Error('Refusing to stop external Hitch service: Missing daemon.pid')
      if (stop.expectedPid !== undefined || stop.expectedInstance !== undefined || stop.requireIdle)
        throw new Error('Expected Hitch service is no longer running')
      return { status: 'stopped', alreadyStopped: true }
    }
    if (!current) throw new Error('Missing daemon.pid')
    const health = installed ? await probe(host, current.port) : await local(current.port).request<Health>('/health')
    if (health?.pid !== current.pid) throw new Error('Daemon PID does not match health response')
    if (stop.expectedPid !== undefined && health.pid !== stop.expectedPid) throw new Error('Hitch daemon PID changed')
    if (stop.expectedInstance !== undefined && health.instanceId !== stop.expectedInstance)
      throw new Error('Hitch daemon instance changed')
    if (stop.requireIdle && (health.scheduler?.active !== 0 || health.scheduler.queued !== 0))
      throw new Error('Refusing to stop Hitch service without a confirmed idle scheduler')
    process.kill(current.pid, 'SIGTERM')
    const until = Date.now() + 10000
    while (alive(current.pid)) {
      if (Date.now() >= until) throw new Error('Daemon shutdown timed out')
      await delay(50)
    }
    if (installed) {
      for (;;) {
        try {
          await checkPortFree(host, current.port)
          break
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
          if (Date.now() >= until) throw new Error(`Daemon port ${current.port} is still occupied`, { cause: error })
          await delay(50)
        }
      }
    }
    const latest = record(path)
    if (latest?.pid === current.pid && latest.port === current.port) unlinkSync(path)
    return { status: 'stopped', ...(installed && { alreadyStopped: false }) }
  }
  if (current) throw new Error('daemon.pid exists; run daemon stop before starting')
  const node = installed ? join(root, process.platform === 'win32' ? 'node.exe' : 'node') : process.execPath
  // Sessions opened without a project must not edit the installation.
  const cwd = installed ? join(dir, 'workspace') : root
  if (installed) mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const env = { ...process.env, HITCH_MODE: mode, HITCH_PORT: String(port), HITCH_AUTH_TOKEN: token ?? process.env.HITCH_AUTH_TOKEN,
    ...(installed && { HITCH_RUNTIME_DIR: dir, HITCH_VAULT_DIR: installedVault(root), HITCH_HOST: host,
      HITCH_WEB_DIST_DIR: resolve(root, process.env.HITCH_WEB_DIST_DIR ?? 'apps/web/dist') }) }
  const logPath = join(dir, 'daemon.log')
  const fd = openSync(path, 'wx', 0o600)
  try {
    const log = openSync(logPath, 'a', 0o600)
    const child = (() => {
      try { return spawn(node, [join(root, 'packages/daemon/dist/cli.js')], {
        cwd, detached: true, windowsHide: true, stdio: ['ignore', log, log], env,
      }) } finally { closeSync(log) }
    })()
    await once(child, 'spawn')
    const exited = once(child, 'exit')
    try {
      writeFileSync(fd, JSON.stringify({ pid: child.pid, port }))
      const until = Date.now() + 10000
      while (Date.now() < until) {
        if (child.exitCode !== null || child.signalCode) throw new Error('Daemon exited during startup; see ' + logPath)
        let health: { pid: number } | undefined
        if (installed || action === 'ensure') {
          health = await probe(host, port, 'startup')
        } else {
          try { health = await local(port).request('/health') }
          catch (error) { if (!(error instanceof TypeError || error instanceof DOMException)) throw error }
        }
        if (health && health.pid === child.pid) {
          child.unref()
          return { status: 'started', pid: child.pid, mode, port }
        }
        await Promise.race([delay(100), exited])
      }
      throw new Error('Daemon startup timed out')
    } catch (error) {
      if (child.exitCode === null && !child.signalCode) {
        child.kill('SIGKILL')
        await exited
      }
      throw error
    }
  } catch (error) { unlinkSync(path); throw error }
  finally { closeSync(fd) }
}

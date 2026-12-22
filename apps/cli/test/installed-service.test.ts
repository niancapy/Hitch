import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Client } from '../src/client.js'
import * as lifecycle from '../src/service.js'
import { ensureService, installedDataDir, installedVaultDir, service } from '../src/service.js'
import { runUpdate } from '../src/update.js'

let root: string, server: string, data: string, runtime: string, port: number, listener: Server

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'hitch installed-'))
  server = join(root, 'server')
  data = join(root, 'user data')
  runtime = join(data, 'runtime')
  vi.stubEnv('HITCH_SERVER_DIR', server)
  vi.stubEnv('HITCH_DATA_DIR', data)
  for (const key of ['HITCH_RUNTIME_DIR', 'HITCH_VAULT_DIR', 'HITCH_HOST', 'HITCH_AUTH_TOKEN', 'HITCH_PORT', 'HITCH_MODE',
    'HITCH_TARGET_SERVER_DIR', 'HITCH_WEB_DIST_DIR'])
    vi.stubEnv(key, undefined)
  listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  port = (listener.address() as AddressInfo).port
})

afterEach(async () => {
  try {
    if (listener.listening) await new Promise<void>(resolve => listener.close(() => resolve()))
    const path = join(runtime, 'daemon.pid')
    if (existsSync(path) && existsSync(join(runtime, 'starts'))) await manage('stop')
  } finally {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
})

function manage(action: string) {
  return service(action, root, 'prod', port, new Client('http://127.0.0.1:' + port), 'fixture')
}

async function installFixture() {
  await new Promise<void>(resolve => listener.close(() => resolve()))
  const dist = join(server, 'packages/daemon/dist')
  mkdirSync(dist, { recursive: true })
  mkdirSync(join(server, 'vault'))
  writeFileSync(join(server, 'vault/mcps.yaml'), 'starter')
  copyFileSync(process.execPath, join(server, process.platform === 'win32' ? 'node.exe' : 'node'))
  writeFileSync(join(dist, 'cli.js'), `
    const fs = require('node:fs')
    const path = require('node:path')
    const env = process.env
    const port = Number(env.HITCH_PORT)
    fs.appendFileSync(path.join(env.HITCH_RUNTIME_DIR, 'starts'), '1')
    const http = require('node:http').createServer((req, res) => {
      if (req.url !== '/health' || req.headers.authorization) return res.writeHead(403).end()
      const state = path.join(env.HITCH_RUNTIME_DIR, 'scheduler')
      res.end(JSON.stringify({ status: 'ok', pid: process.pid, port, pendingApprovals: 0,
        instanceId: 'fixture', scheduler: fs.existsSync(state) ? JSON.parse(fs.readFileSync(state)) : { active: 0, queued: 0 },
        host: env.HITCH_HOST, mode: env.HITCH_MODE, authenticated: env.HITCH_AUTH_TOKEN === 'fixture',
        vault: env.HITCH_VAULT_DIR, web: env.HITCH_WEB_DIST_DIR, cwd: process.cwd() }))
    }).listen(port, env.HITCH_HOST)
    process.once('SIGTERM', () => http.close())
    setTimeout(() => process.exit(1), 30000).unref()
  `)
}

it('locates user data independently of the installation directory', () => {
  expect(installedDataDir()).toBe(data)
  expect(installedVaultDir()).toBe(join(data, 'vault'))
  expect(installedDataDir({ LOCALAPPDATA: root, XDG_DATA_HOME: root }))
    .toBe(join(root, process.platform === 'win32' ? 'Hitch' : 'hitch'))
  if (process.platform === 'linux')
    expect(installedDataDir({ HOME: root })).toBe(join(root, '.local/share/hitch'))
})

it('serializes concurrent ensure calls, clears dead PIDs and preserves personal data across starts', async () => {
  await installFixture()
  mkdirSync(runtime, { recursive: true })
  const exited = spawn(process.execPath, ['-e', ''], { cwd: root, windowsHide: true, timeout: 3000 })
  await once(exited, 'exit')
  const pidFile = join(runtime, 'daemon.pid')
  writeFileSync(pidFile, JSON.stringify({ pid: exited.pid, port }))
  writeFileSync(join(runtime, 'blackboard.sqlite'), 'previous release')
  const ensure = () => ensureService(root, 'prod', port, 'fixture')
  await expect(Promise.all([ensure(), ensure()])).resolves.toEqual([port, port])
  const { pid } = JSON.parse(readFileSync(pidFile, 'utf8'))
  expect(await manage('status')).toMatchObject({ pid, localPid: pid, port, mode: 'prod', host: '127.0.0.1',
    authenticated: true, vault: join(data, 'vault'), web: join(server, 'apps/web/dist'), cwd: join(runtime, 'workspace') })
  expect(readFileSync(join(runtime, 'starts'), 'utf8')).toBe('1')
  expect(existsSync(join(runtime, 'daemon.lock'))).toBe(true)
  expect(existsSync(join(runtime, 'daemon.log'))).toBe(true)
  expect(existsSync(join(root, '.runtime'))).toBe(false)
  expect(existsSync(join(server, '.runtime'))).toBe(false)
  const personal = join(data, 'vault/mcps.yaml')
  expect(readFileSync(personal, 'utf8')).toBe('starter')
  writeFileSync(personal, 'personal')
  await manage('stop')
  expect(existsSync(pidFile)).toBe(false)
  await manage('start')
  expect(readFileSync(personal, 'utf8')).toBe('personal')
  expect(readFileSync(join(runtime, 'blackboard.sqlite'), 'utf8')).toBe('previous release')
}, 15000)

it('reuses the tracked port across terminals when neither port nor mode was specified', async () => {
  await installFixture()
  const started = await manage('start')
  const { pid } = JSON.parse(readFileSync(join(runtime, 'daemon.pid'), 'utf8'))
  expect(started).toMatchObject({ status: 'started', port, pid })
  const client = new Client('http://127.0.0.1:7421', 'fixture')
  const [actual, result] = await Promise.all([
    ensureService(root, 'dev', 7421, 'fixture'),
    service('ensure', root, 'dev', 7421, client, 'fixture'),
  ])
  expect(actual).toBe(port)
  expect(result).toEqual({ status: 'reused', port, pid })
  expect(readFileSync(join(runtime, 'starts'), 'utf8')).toBe('1')
})

it.each([
  { option: '--mode', explicitMode: true, requested: 7421 },
  { option: 'HITCH_MODE', explicitMode: false, requested: 7421 },
  { option: 'HITCH_PORT', explicitMode: false, requested: 7421 },
  { option: 'custom port', explicitMode: false, requested: 8042 },
])('keeps the requested port for $option even with a tracked daemon', async ({ option, explicitMode, requested }) => {
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'daemon.pid'), JSON.stringify({ pid: process.pid, port }))
  if (option === 'HITCH_MODE') vi.stubEnv('HITCH_MODE', 'dev')
  if (option === 'HITCH_PORT') vi.stubEnv('HITCH_PORT', String(requested))
  const health = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    status: 'ok', pid: process.pid + 1, port: requested, pendingApprovals: 0,
  }))
  await expect(ensureService(root, 'dev', requested, 'fixture', explicitMode)).resolves.toBe(requested)
  expect(health).toHaveBeenCalledTimes(1)
  const [url, init] = health.mock.lastCall!
  expect(String(url)).toBe('http://127.0.0.1:' + requested + '/health')
  expect(new Headers(init?.headers).has('authorization')).toBe(false)
})

it('keeps the source checkout on its requested port', async () => {
  vi.stubEnv('HITCH_SERVER_DIR', undefined)
  const dir = join(root, '.runtime')
  mkdirSync(dir)
  writeFileSync(join(dir, 'daemon.pid'), JSON.stringify({ pid: process.pid, port }))
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    status: 'ok', pid: process.pid + 1, port: 7421, pendingApprovals: 0,
  }))
  await expect(ensureService(root, 'dev', 7421)).resolves.toBe(7421)
})

it('respects explicit runtime, vault and bind settings', async () => {
  await installFixture()
  runtime = join(root, 'custom runtime')
  const vault = join(root, 'custom vault')
  mkdirSync(vault)
  writeFileSync(join(vault, 'mcps.yaml'), 'personal')
  vi.stubEnv('HITCH_RUNTIME_DIR', runtime)
  vi.stubEnv('HITCH_VAULT_DIR', vault)
  expect(installedVaultDir()).toBe(vault)
  vi.stubEnv('HITCH_HOST', 'localhost')
  await manage('start')
  expect(await manage('status')).toMatchObject({ host: 'localhost', vault })
  expect(existsSync(join(runtime, 'daemon.pid'))).toBe(true)
  expect(readFileSync(join(vault, 'mcps.yaml'), 'utf8')).toBe('personal')
  expect(existsSync(data)).toBe(false)
})

it('runs the staged service helper against the target installation and stops it once', async () => {
  await installFixture()
  const stage = join(root, 'staging')
  const { build } = createRequire(import.meta.url)('tsup')
  await build({ entry: { service: join(import.meta.dirname, '../src/service-bin.ts') }, outDir: stage,
    format: ['esm'], target: 'node22', removeNodeProtocol: false, splitting: false, noExternal: [/.*/], silent: true })
  writeFileSync(join(stage, 'package.json'), '{"type":"module"}')
  const invoke = async (action: string, ...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [join(stage, 'service.js'), action, '--json', ...args],
      { cwd: stage, windowsHide: true, timeout: 15000 })
    return JSON.parse(stdout)
  }
  vi.stubEnv('HITCH_PORT', String(port))
  vi.stubEnv('HITCH_SERVER_DIR', stage)
  vi.stubEnv('HITCH_TARGET_SERVER_DIR', stage)
  const target = ['--target-server-dir', server]
  const { pid } = await invoke('start', ...target)
  expect(await invoke('check-upgrade', ...target)).toMatchObject({ status: 'ok', pid, localPid: pid, port, mode: 'dev',
    running: true, external: false, instanceId: 'fixture', busy: false, activeRuns: 0, queuedRuns: 0, pendingApprovals: 0,
    web: join(server, 'apps/web/dist') })
  const stop = (expectedPid = pid, instance = 'fixture') => invoke('stop', ...target,
    '--expected-pid', String(expectedPid), '--expected-instance', instance, '--require-idle')
  await expect(stop(pid + 1)).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('PID changed') })
  await expect(stop(pid, 'previous')).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('instance changed') })
  const scheduler = join(runtime, 'scheduler')
  for (const counts of [{ active: 1, queued: 0 }, { active: 0, queued: 1 }, null]) {
    writeFileSync(scheduler, JSON.stringify(counts))
    await expect(stop()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('idle') })
    expect(await invoke('status', ...target)).toMatchObject({ pid, localPid: pid, instanceId: 'fixture' })
  }
  rmSync(scheduler)
  expect(await stop()).toEqual({ status: 'stopped', alreadyStopped: false })
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
  expect(existsSync(join(runtime, 'daemon.pid'))).toBe(false)
  await expect(stop()).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('no longer running') })
  expect(await invoke('stop', ...target)).toEqual({ status: 'stopped', alreadyStopped: true })
  if (process.platform === 'linux') {
    vi.stubEnv('HITCH_TARGET_SERVER_DIR', undefined)
    expect(await invoke('check-upgrade')).toEqual({ status: 'stopped' })
  }
  vi.stubEnv('HITCH_TARGET_SERVER_DIR', server)
  expect(await invoke('start')).toMatchObject({ status: 'started', port })
}, 30000)

it('checks and stops the tracked daemon before extracting the Linux upgrade', async () => {
  await installFixture()
  await manage('start')
  const lifecycleCalls = vi.spyOn(lifecycle, 'service')
  const asset = { name: 'Hitch-Server-linux-x64.tar.gz', browser_download_url: 'https://example.invalid/package',
    digest: 'sha256:' + createHash('sha256').update('archive').digest('hex') }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ tag_name: 'v1.1.0', html_url: 'https://example.invalid', assets: [asset] }))
    .mockResolvedValueOnce(new Response('archive'))
  const steps: string[] = []
  await runUpdate({ serverDir: server, component: 'server', check: false, yes: true, restart: false, json: true,
    env: { HITCH_SERVER_DIR: server, HITCH_VERSION: '1.0.0' }, platform: 'linux', arch: 'x64', fetch,
    tempRoot: root, output: new PassThrough(), runProcess: async command => {
      expect(existsSync(join(runtime, 'daemon.pid'))).toBe(false)
      steps.push(command)
    } })
  expect(lifecycleCalls.mock.calls.map(([action]) => action)).toEqual(['check-upgrade', 'stop'])
  expect(steps).toEqual(['tar', 'sh'])
})

it.each([[2, 0, true], [0, 3, true], [0, 0, false]] as const)(
  'reports active %i and queued %i independently of pending approvals', async (active, queued, busy) => {
    mkdirSync(runtime, { recursive: true })
    writeFileSync(join(runtime, 'daemon.pid'), JSON.stringify({ pid: process.pid, port }))
    const health = { status: 'ok', pid: process.pid, port, mode: 'prod', instanceId: 'local',
      scheduler: { active, queued }, pendingApprovals: 1 }
    listener.on('request', (_, res) => res.end(JSON.stringify(health)))
    expect(await manage('check-upgrade')).toEqual({ ...health, localPid: process.pid, external: false,
      running: true, busy, activeRuns: active, queuedRuns: queued })
  })

it('preserves a replacement PID record while the previous daemon exits', async () => {
  await installFixture()
  const { pid } = await manage('start') as { pid: number }
  const path = join(runtime, 'daemon.pid')
  const replacement = JSON.stringify({ pid, port: port === 65535 ? 65534 : port + 1 })
  const kill = process.kill
  vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    const sent = kill(target, signal)
    if (signal === 'SIGTERM') writeFileSync(path, replacement)
    return sent
  })
  await manage('stop')
  expect(readFileSync(path, 'utf8')).toBe(replacement)
})

it('retains the PID record if the process exits but its port remains occupied', async () => {
  mkdirSync(runtime, { recursive: true })
  const path = join(runtime, 'daemon.pid')
  const current = { pid: process.pid, port }
  writeFileSync(path, JSON.stringify(current))
  listener.on('request', (_, res) => res.end(JSON.stringify({ ...current, status: 'ok', pendingApprovals: 0 })))
  let exited = false
  vi.spyOn(process, 'kill').mockImplementation((_, signal) => {
    if (exited) throw Object.assign(new Error('exited'), { code: 'ESRCH' })
    if (signal === 'SIGTERM') {
      exited = true
      vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValue(10001)
    }
    return true
  })
  await expect(manage('stop')).rejects.toThrow(`Daemon port ${port} is still occupied`)
  expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(current)
})

it('refuses a non-loopback health check before contacting a remote host or signalling', async () => {
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'daemon.pid'), JSON.stringify({ pid: process.pid, port }))
  vi.stubEnv('HITCH_HOST', 'remote.invalid')
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected connection'))
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  await expect(manage('check-upgrade')).rejects.toThrow('loopback')
  await expect(manage('stop')).rejects.toThrow('loopback')
  expect(fetch).not.toHaveBeenCalled()
  expect(kill).not.toHaveBeenCalledWith(process.pid, 'SIGTERM')
})

it('reuses a running Hitch without adopting it or forwarding credentials', async () => {
  const health = { status: 'ok', pid: process.pid, port, pendingApprovals: 0 }
  listener.on('request', (req, res) => {
    if (req.url !== '/health' || req.headers.authorization) return res.writeHead(403).end()
    res.end(JSON.stringify(health))
  })
  await expect(ensureService(root, 'dev', port, 'fixture')).resolves.toBe(port)
  expect(await manage('ensure')).toEqual({ status: 'reused', pid: process.pid, port })
  expect(await manage('status')).toEqual({ ...health, localPid: null })
  expect(await manage('check-upgrade')).toEqual({ ...health, localPid: null, running: true, external: true,
    busy: false, activeRuns: 0, queuedRuns: 0, mode: null, instanceId: null })
  await expect(manage('stop')).rejects.toThrow(/external.*Missing daemon.pid/i)
  expect(existsSync(join(data, 'vault'))).toBe(false)
})

it('reports stopped for upgrades only when neither a listener nor a live PID owns the service', async () => {
  await installFixture()
  expect(await manage('check-upgrade')).toEqual({ status: 'stopped', running: false, external: false, localPid: null,
    pid: null, port, mode: 'prod', instanceId: null, busy: false, activeRuns: 0, queuedRuns: 0, pendingApprovals: 0 })
  const pidFile = join(runtime, 'daemon.pid')
  expect(existsSync(pidFile)).toBe(false)
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, port }))
  await expect(manage('check-upgrade')).rejects.toThrow('No Hitch service listening')
  expect(existsSync(pidFile)).toBe(true)
})

it('reports an idle loopback port as stopped on timeout and then starts the daemon', async () => {
  await installFixture()
  const timeout = new DOMException('Connection timed out', 'TimeoutError')
  const fetchHealth = globalThis.fetch
  vi.spyOn(globalThis, 'fetch')
    .mockRejectedValueOnce(timeout)
    .mockRejectedValueOnce(timeout)
    .mockImplementationOnce(async () => {
      // The original connection can time out after the child has already started listening.
      await vi.waitFor(async () => {
        const response = await fetchHealth('http://127.0.0.1:' + port + '/health', { signal: AbortSignal.timeout(1000) })
        expect(await response.json()).toMatchObject({ status: 'ok', port })
      }, { timeout: 3000 })
      throw timeout
    })
  await expect(manage('status')).rejects.toThrow('No Hitch service listening on port ' + port)
  expect(existsSync(join(runtime, 'daemon.pid'))).toBe(false)
  expect(await manage('ensure')).toMatchObject({ status: 'started', port })
  expect(readFileSync(join(runtime, 'starts'), 'utf8')).toBe('1')
})

it('protects a bound loopback port when its HTTP server never answers', async () => {
  await expect(manage('ensure')).rejects.toMatchObject({ code: 'EADDRINUSE' })
  expect(listener.listening).toBe(true)
  expect(existsSync(join(runtime, 'daemon.pid'))).toBe(false)
  expect(existsSync(join(data, 'vault'))).toBe(false)
})

it('does not try a temporary bind on a wildcard host', async () => {
  vi.stubEnv('HITCH_HOST', '0.0.0.0')
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new DOMException('Connection timed out', 'TimeoutError'))
  await expect(manage('ensure')).rejects.toThrow(/Cannot verify Hitch/)
})

it('refuses a foreign service and never signals a PID that disagrees with Hitch health', async () => {
  let health: object = { status: 'ok', port, pid: process.pid }
  listener.on('request', (_, res) => res.end(JSON.stringify(health)))
  await expect(manage('ensure')).rejects.toThrow(/occupied/)
  const pidFile = join(runtime, 'daemon.pid')
  expect(existsSync(pidFile)).toBe(false)
  const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
  writeFileSync(pidFile, JSON.stringify({ pid: process.pid, port }))
  await expect(manage('stop')).rejects.toThrow(/occupied/)
  health = { status: 'ok', port, pid: process.pid + 1, pendingApprovals: 0 }
  const probe = vi.spyOn(globalThis, 'fetch')
  await expect(ensureService(root, 'dev', 7421, 'fixture')).rejects.toThrow(/PID does not match/)
  expect(probe).toHaveBeenCalledTimes(1)
  const [url, init] = probe.mock.lastCall!
  expect(String(url)).toBe('http://127.0.0.1:' + port + '/health')
  expect(new Headers(init?.headers).has('authorization')).toBe(false)
  await expect(manage('stop')).rejects.toThrow(/PID does not match/)
  health = { status: 'ok', port: port + 1, pid: process.pid, pendingApprovals: 0 }
  await expect(manage('stop')).rejects.toThrow(/occupied/)
  expect(kill).not.toHaveBeenCalledWith(process.pid, 'SIGTERM')
  expect(existsSync(pidFile)).toBe(true)
})

it('leaves no PID after a failed launch and allows another attempt', async () => {
  await installFixture()
  const cli = join(server, 'packages/daemon/dist/cli.js')
  const original = readFileSync(cli)
  writeFileSync(cli, 'process.exit(2)')
  await expect(manage('ensure')).rejects.toThrow(/exited/)
  expect(existsSync(join(runtime, 'daemon.pid'))).toBe(false)
  writeFileSync(cli, original)
  expect(await manage('ensure')).toMatchObject({ status: 'started', port })
})

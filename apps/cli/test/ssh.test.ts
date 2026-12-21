import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Client } from '../src/client.js'
import { run } from '../src/commands.js'
import * as diagnostics from '../src/doctor.js'
import * as lifecycle from '../src/service.js'
import { sshBridge } from '../src/ssh.js'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

let root: string, args: readonly string[], child: ChildProcess | undefined
let failure: string
const fixture = String.raw`
const [local, remote, failure] = process.argv.slice(2)
if (failure === 'ssh') {
  console.error('Host key verification failed')
  process.exit(255)
}
require('node:http').createServer(async (req, res) => {
  let text = ''
  for await (const part of req) text += part
  require('node:fs').appendFileSync('requests', JSON.stringify({
    path: req.url, auth: req.headers.authorization, body: text && JSON.parse(text),
  }) + '\n')
  if (failure === 'hang') return
  const health = { status: 'ok', pid: process.pid, port: Number(remote), mode: 'prod', pendingApprovals: 0 }
  if (failure !== 'legacy') health.instanceId = 'fc796005-e938-4f02-af7b-d495e5bdb6ca'
  if (failure === 'port') health.port++
  if (failure === 'other') delete health.pendingApprovals
  if (req.url === '/health') return res.end(JSON.stringify(health))
  if (failure === 'http') return res.writeHead(403).end('access denied')
  if (req.url.startsWith('/api/events/stream')) {
    if (failure === '401' || failure === '403') return res.writeHead(Number(failure)).end('denied')
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    return res.write(': connected\n\n')
  }
  if (req.url.endsWith('/prompt')) {
    if (failure === 'pending') return
    if (failure === 'queued') return res.end('{"status":"queued","position":2}')
    if (failure === 'interrupted') return res.end('{"text":"partial","interrupted":true}')
    return res.end('{"text":"remote reply"}')
  }
  if (req.url === '/api/tasks') return res.end('[{"id":"id","title":"remote task","status":"running"}]')
  if (req.url === '/api/tasks/id') return res.end(JSON.stringify({
    task: { id: 'id', title: 'remote task', worktree_path: process.cwd() }, runs: [],
    artifacts: [{ id: 'patch', title: 'patch', kind: 'diff_summary', version: 1, content_md: 'remote diff' }],
  }))
  res.end('[]')
}).listen(Number(local), '127.0.0.1')
`

function requests() {
  return readFileSync(join(root, 'requests'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'hitch-ssh-'))
  writeFileSync(join(root, 'forward.cjs'), fixture)
  failure = ''
  child = undefined
  for (const key of ['HITCH_SERVER_DIR', 'HITCH_SSH', 'HITCH_DAEMON_URL', 'HITCH_SSH_CONFIG', 'HITCH_AUTH_TOKEN', 'HITCH_MODE', 'HITCH_PORT'])
    vi.stubEnv(key, undefined)
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process')
  vi.mocked(spawn).mockImplementation((file, argv, options) => {
    expect(file).toBe('ssh')
    expect(options.shell).toBeFalsy()
    args = argv
    const forward = args[args.indexOf('-L') + 1]!
    expect(forward).toMatch(/^127\.0\.0\.1:\d+:127\.0\.0\.1:\d+$/)
    const [, local, , remote] = forward.split(':')
    child = actual.spawn(process.execPath, ['forward.cjs', local!, remote!, failure], { ...options, cwd: root, timeout: 10000 })
    return child
  })
})

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await once(child, 'close')
  }
  vi.restoreAllMocks()
  vi.mocked(spawn).mockReset()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true, maxRetries: 10 })
})

it('uses a strict loopback tunnel, forwards cwd verbatim, and keeps the token out of ssh and health', async () => {
  vi.stubEnv('HITCH_SERVER_DIR', root)
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValue(7421)
  const key = join(root, 'key with spaces')
  expect(await run(['--ssh', 'alice@host', '--remote-port', '8742', '--ssh-port', '2222', '--identity', key,
    '--token', 'fixture', '--cwd', '/repo with spaces', 'run', 'dev', 'goal'], root)).toBe(0)
  expect(ensure).not.toHaveBeenCalled()
  expect(args).toEqual(expect.arrayContaining(['-N', '-L', 'BatchMode=yes', 'ExitOnForwardFailure=yes',
    'StrictHostKeyChecking=yes', 'ConnectTimeout=10', 'ServerAliveInterval=15', 'ServerAliveCountMax=3']))
  expect(args.slice(-6)).toEqual(['-p', '2222', '-i', key, '--', 'alice@host'])
  expect(args).not.toContain('-F')
  expect(args).not.toContain('fixture')
  expect(args[args.indexOf('-L') + 1]).toMatch(/:8742$/)
  expect(requests()).toEqual([{ path: '/health', body: '' }, {
    path: '/api/roles/dev/run', auth: 'Bearer fixture',
    body: { goal_md: 'goal', title: 'goal', created_by: 'cli', cwd: '/repo with spaces' },
  }])
  expect(child?.killed).toBe(true)
})

it('adds ready cards to a remote project over SSH without starting a local service', async () => {
  vi.stubEnv('HITCH_SERVER_DIR', root)
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValue(7421)
  await run(['--ssh', 'worker', '--json', '--token', 'fixture', 'board', 'add', 'title', 'goal',
    '--cwd', '/remote repo', '--bot', 'b1', '--ready'], root)
  expect(ensure).not.toHaveBeenCalled()
  expect(requests()).toEqual([{ path: '/health', body: '' }, {
    path: '/api/board/cards', auth: 'Bearer fixture',
    body: { title: 'title', goal_md: 'goal', repo_path: '/remote repo', bot_id: 'b1', status: 'todo' },
  }])
})

it('respects SSH config aliases, picks up HITCH_SSH and never consults a local PID for status', async () => {
  vi.stubEnv('HITCH_SSH', 'alias')
  vi.stubEnv('HITCH_SSH_CONFIG', join(root, 'isolated config'))
  await run(['--json', 'daemon', 'status'], root)
  expect(args.slice(-4)).toEqual(['-F', join(root, 'isolated config'), '--', 'alias'])
  expect(args).not.toContain('-p')
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"localPid":null'))
  expect(existsSync(join(root, '.runtime'))).toBe(false)
})

it('runs chat and reads remote diff summaries even when the worktree path exists locally', async () => {
  vi.stubEnv('HITCH_SSH', 'alias')
  await run(['chat'], root, Readable.from(['hello\n/quit\n']))
  expect(console.log).toHaveBeenCalledWith('remote reply')
  expect(child?.killed).toBe(true)
  await run(['diff', 'id'], root)
  expect(console.log).toHaveBeenCalledWith('remote diff')
})

function terminal() {
  const input = Object.assign(new PassThrough(), { isTTY: true, ref() {}, unref() {}, setRawMode: vi.fn() })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 100, rows: 30 })
  let screen = ''
  output.on('data', chunk => { screen += chunk })
  return { input, output: output as unknown as NodeJS.WriteStream, screen: () => screen }
}

it('identifies the remote service in the default TUI and uses its diff summary', async () => {
  const { input, output, screen } = terminal()
  const done = run(['--ssh', 'alice@host', '--ssh-port', '2222', '--remote-port', '7420', '--token', 'fixture'], root, input, output)
  try {
    await vi.waitFor(() => expect(screen()).toContain('在线'), { timeout: 3000 })
    expect(screen()).toContain('Hitch [prod]')
    expect(screen()).toContain('SSH alice@host:2222 · 服务 7420')
    expect(screen()).not.toContain('http://127.0.0.1:')
    expect(requests().filter(r => r.path === '/health').every(r => !r.auth)).toBe(true)
    expect(requests()).toContainEqual(expect.objectContaining({ path: expect.stringContaining('/api/events/stream'), auth: 'Bearer fixture' }))
    input.write('\t')
    await vi.waitFor(() => expect(screen()).toContain('remote diff'))
  } finally {
    input.write('\x03')
    await done
    input.end()
    output.end()
  }
  expect(child?.killed).toBe(true)
  expect(screen()).toContain('\x1b[?1049l')
})

it('unmounts Ink and aborts the local prompt and stream when SSH disconnects', async () => {
  failure = 'pending'
  const fetch = vi.spyOn(globalThis, 'fetch')
  const { input, output, screen } = terminal()
  const done = run(['--ssh', 'host', 'tui'], root, input, output)
  let signals: AbortSignal[]
  try {
    await vi.waitFor(() => expect(screen()).toContain('在线'), { timeout: 3000 })
    input.write('hello')
    await vi.waitFor(() => expect(screen()).toContain('hello'))
    input.write('\r')
    await vi.waitFor(() => expect(requests().some(r => r.path.endsWith('/prompt'))).toBe(true))
    signals = fetch.mock.calls.filter(([url]) => /\/prompt$|\/events\/stream\?/.test(String(url))).map(([, init]) => init!.signal!)
    expect(signals.map(s => s.aborted)).toEqual([false, false])
  } finally {
    child?.kill()
    await expect(done).rejects.toThrow('SSH disconnected')
    input.end()
    output.end()
  }
  expect(signals.every(s => s.aborted)).toBe(true)
  expect(input.setRawMode).toHaveBeenLastCalledWith(false)
  expect(output.listenerCount('resize')).toBe(0)
  expect(screen()).toContain('\x1b[?1049l')
  expect(requests().some(r => r.path.endsWith('/cancel'))).toBe(false)
})

it.each(['401', '403'])('stops retrying an unauthorized event stream (%s)', async status => {
  failure = status
  const { input, output, screen } = terminal()
  const done = run(['--ssh', 'host', 'tui'], root, input, output)
  try {
    await vi.waitFor(() => expect(screen()).toContain('鉴权失败'), { timeout: 3000 })
    await new Promise(resolve => setTimeout(resolve, 1150))
    expect(requests().filter(r => r.path.startsWith('/api/events/stream'))).toHaveLength(1)
  } finally {
    input.write('\x03')
    await done
    input.end()
    output.end()
  }
})

it('shows the SSH target and actual mode in chat and reports queued and interrupted replies', async () => {
  failure = 'queued'
  const { input, output, screen } = terminal()
  const done = run(['--ssh', 'alias', 'chat'], root, input, output)
  input.end('hello\r/quit\r')
  await done
  output.end()
  expect(screen()).toContain('SSH alias · 服务 7421')
  expect(screen()).toContain('[prod]')
  expect(console.log).toHaveBeenCalledWith('已排队 #2')
  await run(['--ssh', 'alias', '--json', 'ask', 'hello'], root)
  expect(console.log).toHaveBeenCalledWith('{"status":"queued","position":2}')
  failure = 'interrupted'
  await run(['--ssh', 'alias', 'ask', 'hello'], root)
  expect(console.log).toHaveBeenCalledWith('partial\n已中断')
})

it('rejects local commands, ambiguous routes, relative paths and option injection before launch', async () => {
  for (const bad of [['--identity', 'key', 'tasks'], ['--remote-port', '1', 'tasks'], ['--ssh-port', '2', 'tasks'],
    ['--ssh=-oProxyCommand=bad', 'tasks'], ['--ssh', 'name@-bad', 'tasks'], ['--ssh', 'two words', 'tasks'],
    ['--ssh', 'a', '--ssh', 'b', 'tasks'], ['--ssh', '', 'tasks'], ['--cwd', 'relative', 'run', 'dev', 'goal'],
    ['--cwd', 'C:relative', 'play', 'task', 'goal'], ['--cwd', '/repo', 'tasks']])
    await expect(run(bad, root)).rejects.toThrow()
  vi.stubEnv('HITCH_SSH', 'host')
  for (const bad of [['doctor'], ['daemon', 'start'], ['daemon', 'stop'], ['promote', 'branch'], ['rollback'],
    ['--url', 'http://local.test', 'tasks'], ['--remote-port', '65536', 'tasks'], ['--ssh-port', '0', 'tasks'],
    ['--identity=-oProxyCommand=bad', 'tasks']])
    await expect(run(bad, root)).rejects.toThrow()
  vi.stubEnv('HITCH_DAEMON_URL', 'http://local.test')
  await expect(run(['tasks'], root)).rejects.toThrow('--url')
  expect(spawn).not.toHaveBeenCalled()
})

it.each([['port', 'Hitch'], ['other', 'Hitch'], ['ssh', 'Host key verification failed'], ['http', 'access denied']])(
  'fails closed and reaps ssh on %s errors', async (reason, message) => {
    failure = reason
    await expect(run(['--ssh', 'host', 'tasks', '--json'], root)).rejects.toThrow(message)
    expect(child?.exitCode ?? child?.signalCode).not.toBeNull()
    if (reason === 'port' || reason === 'other') expect(requests()).toHaveLength(1)
  })

it.each(['end', 'destroy'] as const)('reports the verified tunnel endpoint and closes it on stdin %s', async action => {
  const input = new PassThrough(), output = new PassThrough()
  if (action === 'destroy') failure = 'legacy'
  vi.stubEnv('HITCH_SSH_CONFIG', join(root, 'config'))
  const done = sshBridge(['--ssh', 'alias'], input, output)
  const [line] = await once(output, 'data')
  const result = JSON.parse(String(line))
  expect(result.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  expect(result.instanceId).toBe(action === 'destroy' ? undefined : 'fc796005-e938-4f02-af7b-d495e5bdb6ca')
  expect(args.slice(-4)).toEqual(['-F', join(root, 'config'), '--', 'alias'])
  expect(args).not.toContain('-p')
  expect(requests()).toHaveLength(1)
  input[action]()
  await done
  expect(child?.killed).toBe(true)
})

it('closes a tunnel when the desktop exits during the health probe', async () => {
  failure = 'hang'
  const input = new PassThrough(), output = new PassThrough()
  const done = sshBridge(['--ssh', 'host'], input, output)
  await vi.waitFor(() => expect(existsSync(join(root, 'requests'))).toBe(true))
  input.end()
  await done
  expect(output.readableLength).toBe(0)
  expect(child?.killed).toBe(true)
})

it('reaps ssh on termination and removes the signal handler', async () => {
  const before = process.listeners('SIGTERM')
  const input = new PassThrough(), output = new PassThrough()
  const done = sshBridge(['--ssh', 'host'], input, output)
  await once(output, 'data')
  const handler = process.listeners('SIGTERM').find(listener => !before.includes(listener))!
  handler('SIGTERM')
  await expect(done).rejects.toThrow('SSH interrupted')
  expect(child?.killed).toBe(true)
  expect(process.listeners('SIGTERM')).toEqual(before)
  input.end()
})

it('ends idle chat on disconnect without starting a local service', async () => {
  const input = new PassThrough()
  vi.stubEnv('HITCH_SERVER_DIR', root)
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValue(7421)
  const done = run(['--ssh', 'host', 'chat'], root, input)
  await vi.waitFor(() => expect(input.listenerCount('data')).toBeGreaterThan(0))
  child!.kill()
  await expect(done).rejects.toThrow('SSH disconnected')
  expect(ensure).not.toHaveBeenCalled()
  input.end()
})

it.each([['logs', '/api/events/stream'], ['chat', '/api/main-agent/prompt']])(
  'cancels active %s locally before closing the tunnel on termination', async (command, path) => {
    failure = 'pending'
    const notice = vi.spyOn(console, 'error').mockImplementation(() => {})
    const input = new PassThrough()
    const before = process.listeners('SIGTERM')
    const done = run(['--ssh', 'host', ...(command === 'logs' ? ['logs', 'id'] : ['chat'])], root, input)
    if (command === 'chat') input.write('wait\n')
    await vi.waitFor(() => expect(existsSync(join(root, 'requests')) && requests().some(r => r.path.startsWith(path))).toBe(true))
    const handler = process.listeners('SIGTERM').find(listener => !before.includes(listener))!
    handler('SIGTERM')
    await expect(done).rejects.toThrow('SSH interrupted')
    if (command === 'chat') expect(notice).toHaveBeenCalledWith(expect.stringContaining('远端请求可能仍在执行'))
    expect(requests().some(r => r.path.endsWith('/cancel'))).toBe(false)
    expect(child?.killed).toBe(true)
    input.end()
  },
)

it.each(['run', 'play'])('defaults %s to the caller directory for local services', async command => {
  const args = [command, 'dev', 'goal']
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValue(7421)
  const request = vi.spyOn(Client.prototype, 'request').mockResolvedValue({})
  mkdirSync(join(root, 'packages/daemon/dist'), { recursive: true })
  writeFileSync(join(root, 'packages/daemon/dist/cli.js'), '')
  await run(args, root)
  vi.stubEnv('HITCH_SERVER_DIR', join(root, 'server'))
  await run(args, root)
  await run(['--url', 'http://fixture.test', ...args], root)
  await run(['--ssh', 'host', ...args], root)
  await run(['--ssh', 'host', '--cwd', '/remote/repo', ...args], root)
  expect(request.mock.calls.map(([, body]) => (body as { cwd?: string }).cwd))
    .toEqual([root, root, undefined, undefined, '/remote/repo'])
  expect(ensure).toHaveBeenCalledTimes(2)
})

it('uses the discovered port for local requests and distinguishes --mode from environment defaults', async () => {
  const server = join(root, 'server')
  vi.stubEnv('HITCH_SERVER_DIR', server)
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValueOnce(18421).mockResolvedValue(7420)
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json([]))
  await run(['tasks'], root)
  vi.stubEnv('HITCH_MODE', 'prod')
  await run(['tasks'], root)
  await run(['tasks', '--mode', 'prod'], root)
  expect(ensure.mock.calls).toEqual([
    [server, 'dev', 7421, undefined, false],
    [server, 'prod', 7420, undefined, false],
    [server, 'prod', 7420, undefined, true],
  ])
  expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
    'http://127.0.0.1:18421/api/tasks', 'http://127.0.0.1:7420/api/tasks', 'http://127.0.0.1:7420/api/tasks',
  ])
})

it('ensures installed local API commands only and resolves doctor and daemon from the server directory', async () => {
  const server = join(root, 'server')
  vi.stubEnv('HITCH_SERVER_DIR', server)
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValue(7421)
  const service = vi.spyOn(lifecycle, 'service').mockResolvedValue({ status: 'stopped' })
  const doctor = vi.spyOn(diagnostics, 'doctor').mockResolvedValue([])
  const request = vi.spyOn(Client.prototype, 'request').mockResolvedValue([])
  await run(['play', 'book', 'goal', '--cwd', 'D:\\repo', '--token', 'fixture'], root)
  expect(ensure).toHaveBeenCalledWith(server, 'dev', 7421, 'fixture', false)
  expect(request).toHaveBeenCalledWith('/api/playbooks/book/run', expect.objectContaining({ cwd: 'D:\\repo' }))
  await run(['--url', 'http://fixture.test', 'tasks', '--json'], root)
  await run(['doctor'], root)
  expect(doctor).toHaveBeenCalledWith(server, expect.any(Client), { mode: 'dev', port: 7421, explicitMode: false })
  for (const action of ['start', 'stop', 'status']) {
    await run(['daemon', action], root)
    expect(service).toHaveBeenCalledWith(action, server, 'dev', 7421, expect.any(Client), undefined, false)
  }
  expect(ensure).toHaveBeenCalledTimes(1)
})

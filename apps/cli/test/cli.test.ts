import { setTimeout as delay } from 'node:timers/promises'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, symlinkSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { PassThrough, Readable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import type { BoardData } from '@hitch/shared'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { resolveBash, run } from '../src/commands.js'
import * as lifecycle from '../src/service.js'
import { Client } from '../src/client.js'

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn: vi.fn(actual.spawn) }
})

let root: string, url: string, server: Server
let reply: unknown
let stream: ((res: ServerResponse) => void) | undefined
const requests: { path: string; auth?: string; last?: string | string[]; body: unknown }[] = []
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'hitch-cli-'))
  requests.length = 0
  reply = { ok: true }; stream = undefined
  server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    requests.push({ path: req.url!, auth: req.headers.authorization, last: req.headers['last-event-id'], body: raw && JSON.parse(raw) })
    if (stream) return stream(res)
    res.end(JSON.stringify(reply))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 })
})
const cli = (...args: string[]) => run(['--url', url, '--json', '--token', 'fixture', ...args], root)

it('starts a source checkout daemon for local commands without HITCH_SERVER_DIR', async () => {
  mkdirSync(join(root, 'packages/daemon/dist'), { recursive: true })
  writeFileSync(join(root, 'packages/daemon/dist/cli.js'), '')
  vi.stubEnv('HITCH_SERVER_DIR', undefined)
  vi.stubEnv('HITCH_DAEMON_URL', undefined)
  reply = []
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValue(Number(new URL(url).port))

  await run(['--json', 'tasks'], root)

  expect(ensure).toHaveBeenCalledWith(root, 'dev', 7421, undefined, false)
  expect(requests).toMatchObject([{ path: '/api/tasks' }])
})

it.each([
  [['ask', 'hello'], '/api/main-agent/prompt', { text: 'hello' }],
  [['run', 'a/b', 'goal'], '/api/roles/a%2Fb/run', { title: 'goal', goal_md: 'goal', created_by: 'cli' }],
  [['play', 'dev', 'goal'], '/api/playbooks/dev/run', { title: 'goal', goal_md: 'goal', created_by: 'cli' }],
  [['approve', 'one'], '/api/approvals/one/decide', { status: 'approved', decided_via: 'cli' }],
  [['reject', 'one', '-m', 'revise'], '/api/approvals/one/decide', { status: 'rejected', decided_via: 'cli', decision_note: 'revise' }],
  [['board', 'add', 'title', 'goal', '--cwd', '/repo'], '/api/board/cards',
    { title: 'title', goal_md: 'goal', repo_path: '/repo', bot_id: null, status: 'backlog' }],
  [['bot', 'add', 'Worker', 'dev', '/repo'], '/api/bots',
    { name: 'Worker', role_id: 'dev', projects: ['/repo'], instructions: '', enabled: true, auto_review: false }],
  [['bot', 'add', 'Worker', 'dev', 'D:\\one', 'D:\\two words', '--auto-review'], '/api/bots',
    { name: 'Worker', role_id: 'dev', projects: ['D:\\one', 'D:\\two words'], instructions: '', enabled: true, auto_review: true }],
  [['tasks'], '/api/tasks', ''], [['nodes'], '/api/nodes', ''], [['approvals'], '/api/approvals', ''],
  [['logs', 't', '--after-seq', '2', '--no-follow'], '/api/events?taskId=t&afterSeq=2', ''],
  [['vault', 'compile', 'coder'], '/api/vault/compile', { role: 'coder' }],
] as [string[], string, unknown][])('sends %j to the daemon', async (args, path, body) => {
  reply = args[0] === 'ask' ? { text: 'reply' } : []
  expect(await cli(...args)).toBe(0)
  expect(requests).toMatchObject([{ path, body, auth: 'Bearer fixture' }])
  expect(console.log).toHaveBeenCalledWith(JSON.stringify(reply))
})

const board: BoardData = {
  roles: [{ id: 'dev', name: 'Developer' }], review_available: true,
  bots: [{ id: 'b/1', version: 7, name: 'Worker', role_id: 'dev', projects: ['/one', '/two'],
    instructions: 'run tests', enabled: true, auto_review: true }],
  cards: [{ id: 'c/1', version: 4, title: 'Feature', goal_md: 'goal', repo_path: '/one', bot_id: 'b/1',
    status: 'in_review', note: 'tests passed', task_id: 'task', created_at: 1, updated_at: 2 }],
}

it('lists cards and bots as tables or full JSON arrays', async () => {
  reply = board
  const table = vi.spyOn(console, 'table').mockImplementation(() => {})
  await run(['--url', url, 'board'], root)
  expect(table).toHaveBeenCalledWith([expect.objectContaining({
    id: 'c/1', title: 'Feature', status: 'in_review', bot: 'Worker', repo_path: '/one', note: 'tests passed',
  })])
  await run(['--url', url, 'bots'], root)
  expect(table).toHaveBeenCalledWith([expect.objectContaining({
    id: 'b/1', name: 'Worker', role_id: 'dev', projects: '/one, /two', enabled: true, auto_review: true,
  })])
  await cli('board')
  await cli('bots')
  expect(console.log).toHaveBeenCalledWith(JSON.stringify(board.cards))
  expect(console.log).toHaveBeenCalledWith(JSON.stringify(board.bots))
  expect(requests.map(r => r.path)).toEqual(Array(4).fill('/api/board'))
})

it.each(['todo', 'backlog', 'review', 'approve', 'reject'])('uses the current card version for board %s', async action => {
  const result = { ...board.cards[0], version: 5 }
  stream = res => { res.end(JSON.stringify(requests.length === 1 ? board : result)) }
  const reason = action === 'reject' ? ['-m', 'revise'] : []
  await cli('board', action, 'c/1', ...reason)
  expect(requests).toMatchObject([
    { path: '/api/board', body: '', auth: 'Bearer fixture' },
    { path: '/api/board/cards/c%2F1', auth: 'Bearer fixture' },
  ])
  expect(requests[1]!.body).toEqual({ version: 4, action, note: reason[1] })
  expect(console.log).toHaveBeenCalledWith(JSON.stringify(result))
})

it.each(['pause', 'resume'])('preserves the version and configuration on local bot %s', async action => {
  vi.stubEnv('HITCH_SERVER_DIR', root)
  vi.stubEnv('HITCH_DAEMON_URL', undefined)
  vi.stubEnv('HITCH_HOST', '127.0.0.1')
  const ensure = vi.spyOn(lifecycle, 'ensureService').mockResolvedValue((server.address() as AddressInfo).port)
  const enabled = action === 'resume'
  const { id, ...config } = board.bots[0]!
  const current = { ...board, bots: [{ id, ...config, enabled: !enabled }] }
  const saved = { id, ...config, enabled, version: 8 }
  stream = res => { res.end(JSON.stringify(requests.length === 1 ? current : saved)) }
  await run(['--json', 'bot', action, id], root)
  expect(ensure).toHaveBeenCalledOnce()
  expect(requests).toMatchObject([{ path: '/api/board', body: '' }, { path: '/api/bots/b%2F1' }])
  expect(requests[1]!.body).toEqual({ ...config, enabled })
  expect(console.log).toHaveBeenCalledWith(JSON.stringify(saved))
})

it('stops at missing IDs and surfaces board conflicts without retrying', async () => {
  reply = board
  await expect(cli('board', 'todo', 'missing')).rejects.toThrow('missing')
  await expect(cli('bot', 'pause', 'missing')).rejects.toThrow('missing')
  expect(requests.map(r => r.path)).toEqual(['/api/board', '/api/board'])
  requests.length = 0
  stream = res => {
    if (requests.length === 1) res.end(JSON.stringify(board))
    else res.writeHead(409).end('version conflict')
  }
  await expect(cli('board', 'approve', 'c/1')).rejects.toThrow('HTTP 409 version conflict')
  expect(requests).toHaveLength(2)
})

it('validates board arguments and option scope before requesting the daemon', async () => {
  for (const args of [
    ['board', 'add', 'a', 'b'], ['board', 'add', 'a', 'b', '--cwd', 'relative'],
    ['board', 'add', 'a', 'b', '--cwd', '/repo', '--bot', ' '], ['board', 'todo'], ['board', 'done', 'x'],
    ['board', 'reject', 'x'], ['board', 'reject', 'x', '-m', ' '], ['board', 'approve', 'x', '-m', 'reason'],
    ['bot', 'add', 'name', 'dev'], ['bot', 'add', 'name', 'dev', '/one', 'relative'],
    ['bot', 'add', 'name', 'dev', '/one', '/one'], ['bot', 'pause', 'one', 'two'],
    ['board', '--ready'], ['tasks', '--bot', 'x'], ['bot', 'resume', 'b', '--auto-review'], ['bots', '--cwd', '/repo'],
  ]) await expect(cli(...args)).rejects.toThrow()
  expect(requests).toHaveLength(0)
})

it.each([['chat', '/exit'], ['', '/quit'], ['chat', '']])('handles REPL %s %s', async (cmd, end) => {
  reply = { text: 'reply' }
  vi.stubEnv('HITCH_DAEMON_URL', url)
  await run(cmd ? [cmd] : [], root, Readable.from(['hello\n' + end + '\n']))
  expect(console.log).toHaveBeenCalledWith('reply')
  expect(requests).toHaveLength(1)
})
it('reports check failures, usage and structured HTTP errors', async () => {
  expect(await cli('-h')).toBe(0)
  expect(await cli('vault', 'check')).toBe(0)
  reply = { ok: false, errors: ['missing prompt'] }
  expect(await cli('vault', 'check')).toBe(1)
  for (const args of [['invalid'], ['ask'], ['rollback', 'extra'], ['reject', 'a'], ['logs', 't', '--after-seq', '-2'],
    ['tasks', '--no-follow'], ['daemon', 'start', '--port', '0'], ['--mode', 'x'], ['--unknown']])
    await expect(cli(...args)).rejects.toThrow()
  stream = res => { res.writeHead(401); res.end(JSON.stringify({ error: 'token required' })) }
  await expect(cli('tasks')).rejects.toThrow('HTTP 401 token required')
})
it('consumes logs until EOF and resumes and aborts an open SSE stream', async () => {
  const event = 'id: 8\r\nevent: tick\r\ndata: {"seq":8}\r\n\r\n'
  stream = res => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(event) }
  await cli('logs', 't')
  expect(console.log).toHaveBeenCalledWith('{"seq":8}')
  stream = res => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(': comment\r\nid: 9\revent: tick\r')
    setImmediate(() => res.write('\ndata: first\ndata: second\n\n'))
  }
  const stop = new AbortController()
  const events = new Client(url).events('a/b', 7, stop.signal, '8')
  expect((await events.next()).value).toEqual({ event: 'tick', id: '9', data: 'first\nsecond' })
  expect(requests.at(-1)).toMatchObject({ path: '/api/events/stream?taskId=a%2Fb&afterSeq=7', last: '8' })
  stop.abort()
  expect((await events.next()).done).toBe(true)
})
it('reads local committed diffs and remote summaries', async () => {
  reply = { task: { worktree_path: null }, artifacts: [] }
  await cli('diff', 't')
  expect(console.log).toHaveBeenCalledWith(JSON.stringify('暂无 Diff'))
  reply = { task: { worktree_path: join(root, 'absent') }, artifacts: [{ kind: 'diff_summary', version: 1, content_md: 'changes' }] }
  await cli('diff', 't')
  expect(console.log).toHaveBeenCalledWith(JSON.stringify('changes'))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', ...args],
    { cwd: root, timeout: 5000, stdio: 'pipe' })
  git('init', '-b', 'main'); git('commit', '--allow-empty', '-m', 'base'); git('switch', '-c', 'change')
  writeFileSync(join(root, 'file'), 'fixture\n'); git('add', 'file'); git('commit', '-m', 'edit')
  reply = { task: { worktree_path: root }, artifacts: [] }
  await cli('diff', 't')
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('+fixture'))
})
it('uses only remote artifacts and blocks local lifecycle and repository actions with a remote URL', async () => {
  const remote = 'https://daemon.invalid'
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    task: { worktree_path: root }, artifacts: [{ kind: 'diff_summary', version: 1, content_md: 'remote' }],
  }))
  const service = vi.spyOn(lifecycle, 'service')
  await run(['--url', remote, 'diff', 't'], root)
  expect(console.log).toHaveBeenLastCalledWith('remote')
  vi.stubEnv('HITCH_DAEMON_URL', remote)
  for (const args of [['daemon', 'stop'], ['daemon', 'start'], ['promote', 'branch'], ['rollback']])
    await expect(run(args, root)).rejects.toThrow('local only')
  expect(fetch).toHaveBeenCalledOnce()
  expect(service).not.toHaveBeenCalled()
  expect(spawn).not.toHaveBeenCalled()
})

it('sends installed API requests to the same IPv6 endpoint that passed the anonymous probe', async () => {
  vi.stubEnv('HITCH_SERVER_DIR', root)
  vi.stubEnv('HITCH_DATA_DIR', root)
  vi.stubEnv('HITCH_RUNTIME_DIR', undefined)
  vi.stubEnv('HITCH_DAEMON_URL', undefined)
  vi.stubEnv('HITCH_HOST', '::1')
  vi.stubEnv('HITCH_PORT', '14601')
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ status: 'ok', pid: process.pid, port: 14601, pendingApprovals: 0 }))
    .mockResolvedValueOnce(Response.json([]))
  await run(['tasks', '--token', 'fixture'], root)
  expect(fetch.mock.calls.map(([url, init]) => [String(url), new Headers(init?.headers).get('authorization')]))
    .toEqual([['http://[::1]:14601/health', null], ['http://[::1]:14601/api/tasks', 'Bearer fixture']])
})

it('passes literal arguments and script exit status', async () => {
  const eol = process.platform === 'win32' ? '\r\n' : '\n'
  mkdirSync(join(root, 'scripts'))
  writeFileSync(join(root, 'scripts/promote.sh'), 'echo "$1"' + eol)
  writeFileSync(join(root, 'scripts/rollback.sh'), 'exit 0' + eol)
  await cli('promote', 'branch;echo other')
  expect(console.log).toHaveBeenCalledWith(JSON.stringify('branch;echo other\n'))
  expect(await cli('rollback')).toBe(0)
  writeFileSync(join(root, 'scripts/rollback.sh'), 'echo refused >&2; exit 9' + eol)
  await expect(cli('rollback')).rejects.toMatchObject({ exitCode: 9, message: 'refused' })
}, 15000)

it('resolves usable bash across platforms and reports actionable diagnostics when missing', () => {
  const posixFiles = new Set(['/usr/bin/bash'])
  expect(resolveBash('promote', { PATH: '/empty:/usr/bin' }, 'linux', p => posixFiles.has(p))).toBe('/usr/bin/bash')
  expect(() => resolveBash('promote', { PATH: '/empty' }, 'linux', p => posixFiles.has(p)))
    .toThrow(/Cannot run hitch promote: bash was not found in PATH/)

  const gitFiles = new Set([
    'C:\\Windows\\System32\\bash.exe',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
  ])
  expect(resolveBash('promote', { PATH: 'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd' }, 'win32', p => gitFiles.has(p)))
    .toBe('C:\\Program Files\\Git\\usr\\bin\\bash.exe')

  const defaultFiles = new Set(['C:\\Program Files\\Git\\bin\\bash.exe'])
  expect(resolveBash('rollback', { PATH: '', ProgramFiles: 'C:\\Program Files' }, 'win32', p => defaultFiles.has(p)))
    .toBe('C:\\Program Files\\Git\\bin\\bash.exe')

  const wslOnly = new Set(['C:\\Windows\\System32\\bash.exe'])
  expect(() => resolveBash('promote', { PATH: 'C:\\Windows\\System32' }, 'win32', p => wslOnly.has(p)))
    .toThrow(/WSL System32\\bash\.exe is not supported.*Git for Windows/)
})
it('starts, probes and stops a daemon using its recorded custom port', async () => {
  vi.stubEnv('HITCH_AUTH_TOKEN', 'fixture')
  const port = (server.address() as AddressInfo).port
  await new Promise<void>(resolve => server.close(() => resolve()))
  mkdirSync(join(root, 'packages/daemon/dist'), { recursive: true })
  writeFileSync(join(root, 'packages/daemon/dist/cli.js'), `
    const server = require('node:http').createServer((req,res) => res.end(JSON.stringify({
      pid:req.headers.authorization ? -1 : process.pid, mode:process.env.HITCH_MODE, port:Number(process.env.HITCH_PORT)
    }))).listen(Number(process.env.HITCH_PORT),'127.0.0.1')
    process.once('SIGTERM', () => server.close())
  `)
  const path = join(root, '.runtime/daemon.pid')
  mkdirSync(join(root, '.runtime'))
  const exited = spawn(process.execPath, ['-e', ''], { cwd: root })
  await once(exited, 'exit')
  writeFileSync(path, JSON.stringify({ pid: exited.pid, port }))
  try {
    await run(['daemon', 'start', '--mode', 'prod', '--port', String(port)], root)
    expect(spawn).toHaveBeenLastCalledWith(process.execPath, [join(root, 'packages/daemon/dist/cli.js')],
      expect.objectContaining({ detached: true, windowsHide: true }))
    await expect(run(['daemon', 'start'], root)).rejects.toThrow('daemon.pid')
    await run(['daemon', 'status'], root)
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"mode": "prod"'))
    await run(['daemon', 'stop'], root)
    expect(existsSync(path)).toBe(false)
  } finally {
    if (existsSync(path)) process.kill(JSON.parse(readFileSync(path, 'utf8')).pid, 'SIGKILL')
  }
  writeFileSync(join(root, 'packages/daemon/dist/cli.js'), 'process.exit(1)')
  await expect(run(['daemon', 'start'], root)).rejects.toThrow('exited')
  expect(existsSync(path)).toBe(false)
})

it('removes the PID file and terminates an unresponsive startup', async () => {
  const dir = join(root, 'packages/daemon/dist')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'cli.js'), "require('node:fs').writeFileSync('started', String(process.pid)); setInterval(() => {}, 1000)")
  // Reserve the port so that an unrelated daemon cannot answer this probe.
  vi.stubEnv('HITCH_AUTH_TOKEN', 'fixture')
  stream = res => { res.end(JSON.stringify({ pid: process.pid })) }
  await expect(run(['daemon', 'start', '--port', String((server.address() as AddressInfo).port)], root)).rejects.toThrow('timed out')
  expect(existsSync(join(root, '.runtime/daemon.pid'))).toBe(false)
  expect(requests.length).toBeGreaterThan(0)
  expect(requests.every(r => r.auth === undefined)).toBe(true)
  const pid = Number(readFileSync(join(root, 'started'), 'utf8'))
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
}, 15000)

it('probes an explicit public health URL without credentials', async () => {
  await cli('daemon', 'status')
  expect(requests).toMatchObject([{ path: '/health', auth: undefined }])
})

it('queries an explicit daemon URL from a read-only directory', async () => {
  chmodSync(root, 0o555)
  try {
    expect(await cli('daemon', 'status')).toBe(0)
    expect(requests).toMatchObject([{ path: '/health', auth: undefined }])
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ ok: true, localPid: null }))
    expect(existsSync(join(root, '.runtime'))).toBe(false)
  } finally { chmodSync(root, 0o700) }
})

it.runIf(process.platform === 'linux')('cleans an unreaped daemon PID before attempting health', async () => {
  const child = spawn(process.execPath, ['-e', ''], { cwd: root })
  const reaped = once(child, 'exit')
  const pid = child.pid!
  // Keep libuv from reaping this fixture until the synchronous PID check has run.
  const until = Date.now() + 2000
  while (!readFileSync('/proc/' + pid + '/stat', 'utf8').includes(') Z ')) {
    if (Date.now() >= until) throw new Error('Fixture did not exit')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
  }
  const path = join(root, '.runtime/daemon.pid')
  mkdirSync(join(root, '.runtime'))
  writeFileSync(path, JSON.stringify({ pid, port: (server.address() as AddressInfo).port }))
  await cli('daemon', 'stop')
  await reaped
  expect(requests).toHaveLength(0)
  expect(existsSync(path)).toBe(false)
})

it.each(['verification', 'merge'])('restores HEAD, index and working tree when promotion times out during %s', async phase => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5000, stdio: 'pipe' }).trim()
  mkdirSync(join(root, 'scripts'))
  copyFileSync(new URL('../../../scripts/promote.sh', import.meta.url), join(root, 'scripts/promote.sh'))
  const helper = join(root, 'verify-stall.cjs')
  writeFileSync(helper, "require('node:fs').writeFileSync('.git/verifying', String(process.pid)); setTimeout(() => {}, 15000)\n")
  writeFileSync(join(root, 'pnpm'), `#!/bin/sh\nexec "${process.execPath.replaceAll('\\', '/')}" "${helper.replaceAll('\\', '/')}"\n`, { mode: 0o755 })
  vi.stubEnv('PATH', root + delimiter + (process.env.PATH ?? ''))
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid')
  writeFileSync(join(root, '.gitignore'), '.gitattributes\n')
  git('add', '.'); git('commit', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  git('switch', '-c', 'feature')
  writeFileSync(join(root, 'feature'), 'new file')
  writeFileSync(join(root, '.gitattributes'), 'feature filter=slow\n')
  git('add', '-f', '.gitattributes', 'feature'); git('commit', '-m', 'feature'); git('switch', 'main')
  if (phase === 'merge') git('config', 'filter.slow.smudge', 'touch .git/merging && sleep 15 && cat')
  const marker = phase === 'merge' ? '.git/merging' : '.git/verifying'
  vi.useFakeTimers({ toFake: ['setTimeout'] })
  try {
    let earlyError: unknown
    const runPromise = cli('promote', 'feature')
    const settled = runPromise.then(
      value => { earlyError = new Error('promote resolved unexpectedly: ' + String(value)) },
      error => { earlyError = error },
    )
    const until = Date.now() + 8000
    try {
      while (!existsSync(join(root, marker))) {
        if (earlyError !== undefined) throw earlyError
        if (Date.now() >= until) throw new Error(phase + ' did not start')
        await delay(10)
      }
    } catch (error) {
      if (earlyError === undefined) {
        vi.advanceTimersByTime(600000)
        await settled
      }
      throw error
    }
    if (phase === 'merge') expect(existsSync(join(root, '.git/index.lock'))).toBe(true)
    else expect(git('rev-parse', 'HEAD')).not.toBe(base)
    expect(existsSync(join(root, '.gitattributes'))).toBe(true)
    vi.advanceTimersByTime(600000)
    await settled
    await expect(runPromise).rejects.toThrow('timed out')
    expect(existsSync(join(root, '.gitattributes'))).toBe(false)
    expect(git('rev-parse', 'HEAD')).toBe(base)
    expect(git('status', '--porcelain')).toBe('')
    expect(existsSync(join(root, '.git/index.lock'))).toBe(false)
    expect(git('write-tree')).toBe(git('rev-parse', 'HEAD^{tree}'))
    if (phase === 'verification') {
      const pid = Number(readFileSync(join(root, marker), 'utf8'))
      expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
    }
  } finally { vi.useRealTimers() }
}, 15000)

it('keeps ask and chat connected across a human approval longer than 30 seconds', async () => {
  stream = res => { setTimeout(() => res.end(JSON.stringify({ text: 'Approved' })), 30500) }
  await Promise.all([cli('ask', 'dispatch'),
    run(['--url', url, 'chat'], root, Readable.from(['dispatch\n/exit\n']))])
  expect(requests.map(r => r.path)).toEqual(['/api/main-agent/prompt', '/api/main-agent/prompt'])
  expect(console.log).toHaveBeenCalledWith('Approved')
  expect(console.log).toHaveBeenCalledWith('{"text":"Approved"}')
}, 40000)

it('cancels an in-flight chat request on terminal Ctrl-C and drops queued input', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const received = new Promise<ServerResponse>(resolve => { stream = resolve })
  const chat = run(['chat', '--url', url], root, input)
  try {
    input.write('waiting\rqueued\r')
    const response = await received
    const closed = once(response, 'close')
    input.write('\x03')
    expect(await chat).toBe(0)
    await closed
    expect(requests).toHaveLength(1)
    expect(console.log).not.toHaveBeenCalled()
  } finally { input.end() }
})

it('serializes a replacement start behind a stop in progress', async () => {
  const port = String((server.address() as AddressInfo).port)
  await new Promise<void>(resolve => server.close(() => resolve()))
  mkdirSync(join(root, 'packages/daemon/dist'), { recursive: true })
  writeFileSync(join(root, 'packages/daemon/dist/cli.js'), `
    const fs = require('node:fs')
    const server = require('node:http').createServer((req, res) => {
      if (process.platform === 'win32' && fs.existsSync('hold-stop')) {
        fs.writeFileSync('stopping', '')
        const timer = setInterval(() => {
          if (fs.existsSync('release')) { clearInterval(timer); res.end(JSON.stringify({ pid: process.pid })) }
        }, 10)
        return
      }
      res.end(JSON.stringify({ pid: process.pid }))
    }).listen(Number(process.env.HITCH_PORT), '127.0.0.1')
    process.once('SIGTERM', () => {
      fs.writeFileSync('stopping', '')
      const timer = setInterval(() => {
        if (fs.existsSync('release')) { clearInterval(timer); server.close() }
      }, 10)
    })
  `)
  const path = join(root, '.runtime/daemon.pid')
  const pid = () => JSON.parse(readFileSync(path, 'utf8')).pid as number
  await run(['daemon', 'start', '--port', port], root)
  try {
    const old = pid()
    if (process.platform === 'win32') writeFileSync(join(root, 'hold-stop'), '')
    const stopping = run(['daemon', 'stop'], root)
    await vi.waitFor(() => expect(existsSync(join(root, 'stopping'))).toBe(true))
    const replacing = run(['daemon', 'start', '--port', port], root)
    if (process.platform === 'win32') {
      await delay(50)
      rmSync(join(root, 'hold-stop'), { force: true })
    }
    writeFileSync(join(root, 'release'), '')
    await Promise.all([stopping, replacing])
    expect(pid()).not.toBe(old)
    await run(['daemon', 'status', '--json'], root)
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ pid: pid(), localPid: pid() }))
    await run(['daemon', 'stop'], root)
    expect(existsSync(path)).toBe(false)
  } finally {
    if (existsSync(path)) process.kill(pid(), 'SIGKILL')
  }
})

it.each([{ args: [], columns: 100 }, { args: ['tui'], columns: 76 }])('opens, redraws and restores the terminal for $args', async ({ args, columns }) => {
  const input = Object.assign(new PassThrough(), { isTTY: true, ref() {}, unref() {}, setRawMode() {} })
  const output = Object.assign(new PassThrough(), { isTTY: true, columns, rows: 30 })
  const rows = new Map<number, string>()
  let screen = '', restored = false
  output.on('data', chunk => {
    const data = String(chunk)
    if (data.includes('\x1b[?1049l')) restored = true
    if (data.includes('\x1b[2J')) rows.clear()
    for (const [, row, line] of data.matchAll(/\x1b\[(\d+);1H(.*?)\x1b\[K/g)) {
      rows.set(Number(row), stripVTControlCharacters(line!))
    }
    screen = Array.from({ length: output.rows }, (_, i) => rows.get(i + 1) ?? '').join('\n')
  })
  let prompt: ServerResponse | undefined
  stream = res => {
    if (res.req.url?.startsWith('/api/events/stream')) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.flushHeaders()
    } else if (res.req.url?.endsWith('/prompt')) prompt = res
    else if (res.req.url?.endsWith('/runtime')) {
      res.end(JSON.stringify({ available: true, running: false, runtime: { driver: 'acp', cliPreset: 'codex' }, presets: ['codex'], providerApis: [] }))
    } else res.end('[]')
  }
  const done = run(['--url', url, ...args], root, input, output as unknown as NodeJS.WriteStream)
  try {
    await vi.waitFor(() => expect(screen).toContain('在线'))
    input.write('你是谁')
    await vi.waitFor(() => expect(screen).toContain('你是谁'))
    input.write('\r')
    await vi.waitFor(() => expect(screen).toContain('思考中'))
    await vi.waitFor(() => expect(prompt).toBeDefined())
    prompt!.end(JSON.stringify({ text: '', interrupted: true }))
    await vi.waitFor(() => expect(screen).toContain('已中断'))
    expect(screen.match(/Enter 发送/g)).toHaveLength(1)
    expect(screen).not.toMatch(/思考中|输入问题或描述/)
    expect(screen).toMatch(/› 你是谁 *\n\n• 已中断/)
    output.columns = 60
    output.rows = 16
    output.emit('resize')
    await vi.waitFor(() => expect(rows.get(15)).toContain('Enter 发送'))
    expect(screen).toContain('Hitch [dev]')
    expect(screen).toMatch(/› 你是谁 *\n\n• 已中断/)
    expect(screen.match(/› █/g)).toHaveLength(1)
  } finally {
    input.write('\x03')
    expect(await done).toBe(0)
    expect(restored).toBe(true)
    input.end()
    output.end()
  }
})
it('requires a TTY for explicit tui and documents the command', async () => {
  await expect(run(['tui'], root, Readable.from([]))).rejects.toThrow('requires an interactive TTY')
  await cli('--help')
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('hitch tui'))
})

it('keeps chat in readline when both streams are terminals', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true })
  const output = Object.assign(new PassThrough(), { isTTY: true })
  let screen = ''
  output.on('data', chunk => { screen += chunk })
  reply = { text: 'from readline' }
  const done = run(['chat', '--url', url], root, input, output as unknown as NodeJS.WriteStream)
  input.end('hello\r/exit\r')
  expect(await done).toBe(0)
  expect(screen).toContain('hitch> ')
  expect(console.log).toHaveBeenCalledWith('from readline')
  expect(requests.map(r => r.path)).toEqual(['/api/main-agent/prompt'])
  output.end()
})
it('gets and switches the engine through hitch agent', async () => {
  reply = {available:true,running:false,runtime:{driver:'acp',cliPreset:'codex'},presets:['antigravity','codex'],providerApis:['openai-completions']}
  await run(['--url', url, 'agent'], root)
  expect(console.log).toHaveBeenCalledWith('ACP · codex')
  await cli('agent'); await cli('agent','--driver','acp','--preset','antigravity')
  await cli('agent','--driver','pi','--base-url','https://model.test','--model','offline','--api-key','secret://test')
  expect(requests.map(r=>r.body)).toEqual(['','',{driver:'acp',cliPreset:'antigravity'}, {driver:'pi',provider:{provider:'custom',api:'openai-completions',baseUrl:'https://model.test',model:'offline',apiKey:'secret://test'}}])
  await expect(cli('agent', '--driver', 'acp', '--preset', 'codex', '--model', '')).rejects.toThrow('参数非法')
  await expect(cli('tasks', '--driver', 'acp')).rejects.toThrow('Engine flags require agent')
})

function createDoctorVault(vault: string) {
  for (const dir of ['roles', 'playbooks']) mkdirSync(join(vault, dir), { recursive: true })
  for (const file of ['roles/main.yaml', 'roles/coder.yaml', 'roles/reviewer.yaml', 'mcps.yaml',
    'playbooks/feature-delivery.yaml', 'playbooks/quick-review.yaml']) writeFileSync(join(vault, file), 'id: fixture')
}

it('reports local doctor checks and distinguishes optional warnings from required failures', async () => {
  vi.stubEnv('HITCH_VAULT_DIR', 'fixtures')
  vi.stubEnv('HITCH_WEB_DIST_DIR', 'site')
  const first = join(root, 'first')
  const wrapperName = process.platform === 'win32' ? 'wrapper.cmd' : 'wrapper'
  mkdirSync(first)
  symlinkSync(wrapperName, join(first, wrapperName))
  vi.stubEnv('PATH', first + delimiter + root)
  vi.stubEnv('HITCH_ACP_CODEX_CMD', 'wrapper')
  vi.stubEnv('HITCH_PTY_ANTIGRAVITY_CMD', join(root, 'wrapper'))
  writeFileSync(join(root, wrapperName), '', { mode: 0o700 })
  writeFileSync(join(root, 'gemini'), '', { mode: 0o600 })
  createDoctorVault(join(root, 'fixtures'))
  mkdirSync(join(root, 'site'))
  reply = { status: 'ok', ok: true }
  expect(await cli('doctor')).toBe(0)
  const { checks } = JSON.parse(vi.mocked(console.log).mock.lastCall![0])
  expect(checks).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: 'ACP codex', status: 'pass', detail: 'wrapper' }),
    expect.objectContaining({ name: 'PTY antigravity', status: 'pass' }),
    expect.objectContaining({ name: 'ACP gemini-cli', status: 'warn' }),
    expect.objectContaining({ name: 'web/index.html', status: 'warn', detail: expect.stringContaining('pnpm build') }),
    expect.objectContaining({ name: 'daemon vault', status: 'pass' }),
  ]))
  expect(requests.map(r => [r.path, r.auth])).toEqual([['/health', 'Bearer fixture'], ['/api/vault/check', 'Bearer fixture'], ['/api/main-agent/runtime', 'Bearer fixture']])
  writeFileSync(join(root, 'site/index.html'), '<main/>')
  reply = { status: 'ok', ok: false, errors: ['invalid role'] }
  expect(await cli('doctor')).toBe(1)
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('invalid role'))
  const offline = ['--url', 'http://127.0.0.1:1', 'doctor']
  expect(await run(offline, root)).toBe(0)
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('[warn] daemon:'))
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('[pass] web/index.html:'))
  const original = Object.getOwnPropertyDescriptor(process.versions, 'node')!
  try {
    for (const version of ['21.7.0', '24.24.0', '25.9.0']) {
      Object.defineProperty(process.versions, 'node', { ...original, value: version })
      expect(await run(offline, root)).toBe(1)
      expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining(`[fail] Node.js: ${version} (requires >= 26)`))
    }
    Object.defineProperty(process.versions, 'node', { ...original, value: '26.0.0' })
    expect(await run(offline, root)).toBe(0)
    expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('[pass] Node.js: 26.0.0 (requires >= 26)'))
  } finally { Object.defineProperty(process.versions, 'node', original) }
  writeFileSync(join(root, 'fixtures/mcps.yaml'), ' ')
  expect(await run(offline, root)).toBe(1)
  expect(console.log).toHaveBeenLastCalledWith(expect.stringContaining('[fail] vault/mcps.yaml:'))
})

it('checks the personal vault and bundled Web console for an installed CLI', async () => {
  const installation = join(root, 'server')
  const data = join(root, 'user data')
  vi.stubEnv('HITCH_SERVER_DIR', installation)
  vi.stubEnv('HITCH_DATA_DIR', data)
  vi.stubEnv('HITCH_VAULT_DIR', undefined)
  vi.stubEnv('HITCH_WEB_DIST_DIR', undefined)
  mkdirSync(join(installation, 'apps/web/dist'), { recursive: true })
  writeFileSync(join(installation, 'apps/web/dist/index.html'), '<main/>')
  createDoctorVault(join(data, 'vault'))
  reply = { status: 'ok', ok: true }
  expect(await cli('doctor')).toBe(0)
  const { checks } = JSON.parse(vi.mocked(console.log).mock.lastCall![0])
  expect(checks).toContainEqual(expect.objectContaining({ name: 'web/index.html', status: 'pass' }))
  writeFileSync(join(data, 'vault/mcps.yaml'), '')
  expect(await cli('doctor')).toBe(1)
})

it('diagnoses a tracked installation without starting it or sending credentials to an unverified PID', async () => {
  const runtime = join(root, 'runtime')
  const port = Number(new URL(url).port)
  vi.stubEnv('HITCH_SERVER_DIR', root)
  vi.stubEnv('HITCH_DATA_DIR', root)
  for (const key of ['HITCH_RUNTIME_DIR', 'HITCH_VAULT_DIR', 'HITCH_MODE', 'HITCH_PORT', 'HITCH_DAEMON_URL'])
    vi.stubEnv(key, undefined)
  mkdirSync(runtime)
  createDoctorVault(join(root, 'vault'))
  const pidFile = join(runtime, 'daemon.pid')
  writeFileSync(pidFile, JSON.stringify({ port, pid: process.pid }))
  const args = ['doctor', '--json', '--token', 'fixture']
  const health = { status: 'ok', ok: true, pid: process.pid, port, pendingApprovals: 0 }
  reply = health
  expect(await run(args, root)).toBe(0)
  const checks = () => JSON.parse(vi.mocked(console.log).mock.lastCall![0]).checks
  expect(checks()).toContainEqual({ name: 'daemon', status: 'pass', detail: url })
  expect(requests.map(r => [r.path, r.auth])).toEqual([
    ['/health', undefined], ['/api/vault/check', 'Bearer fixture'], ['/api/main-agent/runtime', 'Bearer fixture'],
  ])
  requests.length = 0
  reply = { ...health, pid: process.pid + 1 }
  expect(await run(args, root)).toBe(0)
  expect(checks()).toContainEqual(expect.objectContaining({ name: 'daemon', status: 'warn', detail: expect.stringContaining('PID') }))
  expect(requests).toMatchObject([{ path: '/health', auth: undefined }])
  expect(existsSync(join(runtime, 'daemon.lock'))).toBe(false)
  expect(JSON.parse(readFileSync(pidFile, 'utf8'))).toEqual({ port, pid: process.pid })
  const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'))
  expect(await run([...args, '--mode', 'prod'], root)).toBe(0)
  expect(String(fetch.mock.calls[0]![0])).toBe('http://127.0.0.1:7420/health')
  expect(checks()).toContainEqual(expect.objectContaining({ name: 'daemon', status: 'warn' }))
  expect(spawn).not.toHaveBeenCalled()
})

it('uses the same default production port for daemon start and doctor', async () => {
  vi.stubEnv('HITCH_MODE', 'prod')
  vi.stubEnv('HITCH_PORT', undefined)
  vi.stubEnv('HITCH_DAEMON_URL', undefined)
  const start = vi.spyOn(lifecycle, 'service').mockResolvedValue({ status: 'started' })
  await run(['daemon', 'start'], root)
  expect(start.mock.calls[0]?.slice(2, 4)).toEqual(['prod', 7420])
  const health = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'))
  await run(['doctor'], root)
  expect(String(health.mock.calls[0]?.[0])).toBe('http://127.0.0.1:7420/health')
})

it.each(['unauthorized vault', 'non-loopback URL', 'unhealthy daemon'])('reports %s as an optional warning', async scenario => {
  const vault = join(root, 'vault')
  vi.stubEnv('HITCH_VAULT_DIR', vault)
  vi.stubEnv('HITCH_WEB_DIST_DIR', join(root, 'web'))
  vi.stubEnv('HITCH_AUTH_TOKEN', 'doctor-fixture')
  createDoctorVault(vault)
  stream = res => {
    if (res.req.url === '/health') res.end(JSON.stringify({ status: scenario === 'unhealthy daemon' ? 'starting' : 'ok' }))
    else res.writeHead(401).end('Unauthorized')
  }
  const target = scenario === 'non-loopback URL' ? 'http://daemon.invalid' : url
  const fetchSpy = vi.spyOn(globalThis, 'fetch')
  if (scenario === 'non-loopback URL') fetchSpy.mockRejectedValue(new Error('Unexpected network request'))
  expect(await run(['doctor', '--json', '--url', target], root)).toBe(0)
  const { checks } = JSON.parse(vi.mocked(console.log).mock.lastCall![0])
  for (const request of requests) expect(request.auth).toBe('Bearer doctor-fixture')
  if (scenario === 'unauthorized vault') {
    expect(requests.map(r => r.path)).toEqual(['/health', '/api/vault/check', '/api/main-agent/runtime'])
    expect(checks).toContainEqual(expect.objectContaining({ name: 'daemon vault', status: 'warn', detail: expect.stringContaining('401') }))
  } else {
    const local = scenario === 'unhealthy daemon'
    expect(fetchSpy).toHaveBeenCalledTimes(local ? 1 : 0)
    expect(requests.map(r => r.path)).toEqual(local ? ['/health'] : [])
    expect(checks).toContainEqual(expect.objectContaining({ name: 'daemon', status: 'warn',
      detail: expect.stringContaining(local ? 'Unexpected health response' : 'loopback') }))
  }
})

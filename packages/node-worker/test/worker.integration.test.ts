import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { compileRole, loadVault } from '@hitch/core-assets'
import { AcpSessionDriver } from '@hitch/core-drivers'
import { NodeWorker } from '../src/index.js'
import type { Job, Completion } from '../src/client.js'

let root: string, vaultDir: string, worker: NodeWorker, server: ReturnType<typeof createServer>, url: string
let registrations: number[], completions: Completion[], jobs: Job[], events: unknown[], beats: unknown[]
let failures: number, loseRegistration: boolean, unregisters: number
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'hitch-worker-'))
  vaultDir = join(root, 'vault')
  cpSync(fileURLToPath(new URL('../../../vault/', import.meta.url)), vaultDir, { recursive: true, filter: p => basename(p) !== '.git' })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 5000, stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { verify: 'node -e "console.log(12345)"' } }))
  git('add', 'package.json')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture')
  registrations = []; completions = []; jobs = []; events = []; beats = []
  failures = unregisters = 0
  loseRegistration = false
  server = createServer(async (req, res) => {
    const body = []
    for await (const part of req) body.push(part)
    const input = JSON.parse(Buffer.concat(body).toString())
    const reply = (value: unknown, status = 200) => res.writeHead(status).end(JSON.stringify(value))
    if (req.headers.authorization !== 'Bearer offline') return reply({ error: 'Bearer required' }, 401)
    switch (req.url?.split('/').at(-1)) {
      case 'register':
        registrations.push(Date.now())
        if (failures-- > 0) return reply({ error: 'offline' }, 503)
        return reply({ id: input.id, status: 'online' })
      case 'heartbeat':
        beats.push(input)
        if (loseRegistration) { loseRegistration = false; return reply({ error: 'Unknown node' }, 404) }
        return reply({ id: 'worker', status: 'online' })
      case 'claim': return reply({ job: jobs.shift() ?? null })
      case 'events': events.push(input); break
      case 'complete': completions.push(input); break
      case 'unregister': unregisters++; break
      default: return reply({ error: 'unexpected path' }, 404)
    }
    reply({ ok: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
})
afterEach(async () => {
  try { await worker?.stop() } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  }
})
function commitFixture(...files: string[]) {
  execFileSync('git', ['add', '--', ...files], { cwd: root, timeout: 5000 })
  execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    'commit', '-m', 'configure fixture'], { cwd: root, timeout: 5000 })
}
function start(stall?: string) {
  worker = new NodeWorker({ nodeId: 'worker', authToken: 'offline', daemonUrl: url,
    repoRoot: root, runtimeDir: join(root, '.runtime'), vaultDir, tags: ['remote'],
    heartbeatIntervalMs: 20, pollIntervalMs: 10, reconnectBaseDelayMs: 25, reconnectMaxDelayMs: 100 },
  { driverFactory: () => {
    const driver = new AcpSessionDriver({ command: process.execPath,
      args: [fileURLToPath(new URL('./mock-acp.mjs', import.meta.url))],
      env: stall ? { HITCH_TEST_ACP_STALL: stall } : {} })
    if (!stall) return driver
    // Shorten just the stalled RPC deadline so the real driver wins the timer race deterministically.
    return {
      start: opts => driver.start(stall === 'initialize' ? { timeoutMs: 100 } : opts),
      createSession: opts => driver.createSession(stall === 'session/new' ? { ...opts, timeoutMs: 100 } : opts),
      prompt: (text, opts) => driver.prompt(text, stall === 'session/prompt' ? { ...opts, timeoutMs: 100 } : opts),
      close: () => driver.close(),
    }
  } })
  void worker.start()
}
function queue(overrides: Partial<Job> = {}, repoRulesMd?: string) {
  const hash = compileRole(loadVault(vaultDir), { roleId: 'coder', repoRulesMd }).compiledConfigHash
  const job = { jobId: 'job', taskId: 'task', roleId: 'coder', goal_md: 'Create file', compiledConfigHash: hash,
    blackboard: { port: 7421, token: 'mock-run' }, ...overrides }
  jobs.push(job)
  return job
}
it('backs off on registration failures and registers again after daemon restart', async () => {
  failures = 2
  start()
  await vi.waitFor(() => expect(beats.length).toBeGreaterThan(0))
  expect(registrations[1]! - registrations[0]!).toBeGreaterThanOrEqual(23)
  expect(registrations[2]! - registrations[1]!).toBeGreaterThanOrEqual(48)
  loseRegistration = true
  await vi.waitFor(() => expect(registrations).toHaveLength(4))
  expect(beats[0]).toMatchObject({ activeRuns: 0, health: { uptimeMs: expect.any(Number), memoryFreeMb: expect.any(Number) },
    platform: process.platform, detectedPresets: expect.any(Array), herdrAvailable: expect.any(Boolean), workload: { activeRuns: 0, queuedRuns: 0 } })
  await worker.stop()
  expect(unregisters).toBe(1)
})
it.each(['acp', 'pty_fallback'])('executes %s in a real worktree, posts updates and verifies', async driver => {
  if (driver === 'pty_fallback') {
    const path = join(vaultDir, 'roles/coder.yaml')
    writeFileSync(path, readFileSync(path, 'utf8').replace('driver: "acp"', 'driver: "pty_fallback"')
      .replace('cli_preset: "claude-code"', 'cli_preset: "codex"'))
    vi.stubEnv('HITCH_PTY_CODEX_CMD', process.execPath)
    vi.stubEnv('HITCH_PTY_CODEX_ARGS', JSON.stringify(['-e',
      "process.stdin.resume().on('end', () => { require('node:fs').writeFileSync('process-id', 'success'); console.log('finished') })"]))
  }
  const job = queue({ verifyAfter: true })
  start()
  await vi.waitFor(() => expect(completions).toHaveLength(1), { timeout: 8000 })
  expect(completions[0]).toMatchObject({ status: 'succeeded', diffSummary: expect.stringContaining('process-id'),
    artifacts: [{ kind: 'test_log', content_md: expect.stringContaining('12345') }] })
  expect(events).toContainEqual(expect.objectContaining({ type: driver === 'acp' ? 'driver_update' : 'driver_output' }))
  expect(JSON.parse(readFileSync(join(root, '.runtime/snapshots', job.compiledConfigHash + '.json'), 'utf8')))
    .toMatchObject({ compiledConfigHash: job.compiledConfigHash })
}, 10000)
it.each(['stop', 'timeout', 'cost'])('aborts the process group on %s and observes the concurrency limit', async mode => {
  // The job deadline includes Git checkout and ACP startup. Let the fixture publish its PID first.
  queue({ prompt: 'wait-forever', timeoutSec: 10, maxCostUsd: mode === 'cost' ? 0.1 : 1 })
  start()
  const path = join(root, '.runtime/worktrees/task/process-id')
  const pid = await vi.waitFor(() => Number(readFileSync(path, 'utf8')), { timeout: 8000 })
  if (mode === 'stop') {
    queue({ taskId: 'second', jobId: 'second' })
    await vi.waitFor(() => expect(beats).toContainEqual(expect.objectContaining({ activeRuns: 1, activeJobIds: ['job'] })))
    await worker.stop()
    expect(jobs).toHaveLength(1)
  }
  await vi.waitFor(() => expect(completions[0]).toMatchObject({ status: 'aborted' }), { timeout: 15000 })
  if (mode === 'timeout') expect(completions[0]?.errorSummary).toBe('Exceeded timeoutSec')
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10000 })
}, 30000)

it('stops a running verifyAfter process before its deadline and unregisters', async () => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { verify: 'node verify.cjs' } }))
  writeFileSync(join(root, 'verify.cjs'), [
    "process.on('SIGTERM', () => {})",
    "require('node:fs').writeFileSync('verify.pid', String(process.pid))",
    'setTimeout(() => {}, 10000)',
  ].join('\n'))
  commitFixture('package.json', 'verify.cjs')
  queue({ verifyAfter: true, timeoutSec: 15 })
  start()
  const pidFile = join(root, '.runtime/worktrees/task/verify.pid')
  const pid = await vi.waitFor(() => Number(readFileSync(pidFile, 'utf8')), { timeout: 8000 })
  const started = performance.now()
  await worker.stop()
  expect(performance.now() - started).toBeLessThan(2000)
  expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }))
  expect(completions).toMatchObject([{ status: 'aborted', errorSummary: 'Worker stopped' }])
  expect(unregisters).toBe(1)
})

it.each([['refusal', 'failed'], ['cancelled', 'aborted']])('reports ACP %s as %s', async (reason, status) => {
  queue({ prompt: 'fixture-' + reason })
  start()
  await vi.waitFor(() => expect(completions[0]).toMatchObject({ status, errorSummary: 'ACP ' + reason }), { timeout: 8000 })
})

it('inherits repository rules, captures committed changes and reports unmeasured cost once', async () => {
  const rules = 'Repository rule marker for remote compile'
  writeFileSync(join(root, 'AGENTS.md'), rules)
  queue({ prompt: 'fixture-commit unknown-cost' }, rules)
  start()
  await vi.waitFor(() => expect(completions[0]?.status).toBe('succeeded'), { timeout: 8000 })
  const cwd = join(root, '.runtime/worktrees/task')
  expect(execFileSync('git', ['status', '--porcelain'], { cwd, timeout: 5000 }).toString()).toBe('')
  expect(readFileSync(join(cwd, 'prompt.txt'), 'utf8')).toContain(rules)
  expect(completions[0]?.diffSummary).toContain('diff --git a/prompt.txt b/prompt.txt')
  expect(completions[0]).not.toHaveProperty('costUsd')
  expect(events.filter(item => (item as { type: string }).type === 'cost_warning')).toHaveLength(1)
})

it.each(['worktree', 'diff'])('cancels a live Git process during %s', async stage => {
  // Block real Git while checking out the worktree or comparing its updated process-id.
  const pidFile = join(root, 'git.pid')
  writeFileSync(join(root, 'process-id'), 'base')
  writeFileSync(join(root, '.gitattributes'), 'process-id filter=stall\n')
  commitFixture('process-id', '.gitattributes')
  writeFileSync(join(root, 'stall.cjs'), [
    "require('node:fs').writeFileSync(process.env.HITCH_TEST_GIT_PID, String(process.pid))",
    'setTimeout(() => {}, 10000)',
  ].join('\n'))
  vi.stubEnv('HITCH_TEST_GIT_PID', pidFile)
  vi.stubEnv('HITCH_TEST_GIT_FILTER', join(root, 'stall.cjs'))
  execFileSync('git', ['config', 'filter.stall.' + (stage === 'worktree' ? 'smudge' : 'clean'),
    'node "$HITCH_TEST_GIT_FILTER"'], { cwd: root, timeout: 5000 })
  queue()
  start()
  const pid = await vi.waitFor(() => Number(readFileSync(pidFile, 'utf8')), { timeout: 8000 })
  const started = performance.now()
  await worker.stop()
  expect(performance.now() - started).toBeLessThan(2000)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' })), { timeout: 2000 })
  expect(completions[0]).toMatchObject({ status: 'aborted' })
})

it.each(['initialize', 'session/new', 'session/prompt'])('reports aborted when the %s deadline fires first', async stage => {
  for (let i = 0; i < 3; i++) queue({ jobId: 'job-' + i, taskId: 'task-' + i, timeoutSec: 20 })
  start(stage)
  await vi.waitFor(() => expect(completions).toHaveLength(3), { timeout: 15000 })
  for (const completion of completions)
    expect(completion).toMatchObject({ status: 'aborted', errorSummary: 'Exceeded timeoutSec' })
}, 30000)

it('bounds the encoded completion for a worktree with thousands of changed paths', async () => {
  queue({ prompt: 'fixture-large-diff' })
  start()
  await vi.waitFor(() => expect(completions[0]?.status).toBe('succeeded'), { timeout: 15000 })
  const summary = completions[0]!.diffSummary!
  expect(summary.length).toBeLessThanOrEqual(32000)
  expect(summary).toMatch(/\d+ changed files \.\.\. \(truncated\)$/)
  expect(Buffer.byteLength(JSON.stringify(completions[0]))).toBeLessThan(1024 * 1024)
}, 20000)

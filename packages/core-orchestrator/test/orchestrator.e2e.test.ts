import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, existsSync, rmSync, writeFileSync, lstatSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBlackboard, startBlackboardMcpServer, type Blackboard } from '@hitch/core-blackboard'
import { AcpSessionDriver, PtyFallbackDriver, WorktreeManager } from '@hitch/core-drivers'
import { computeConfigHash } from '@hitch/shared'
import { Orchestrator, type OrchestratorOptions } from '../src/index.js'
import { book, vaultFixture } from './fixtures.js'

let root: string, board: Blackboard, mcp: Awaited<ReturnType<typeof startBlackboardMcpServer>>
let options: OrchestratorOptions
const tokens: string[] = []
let mode: string
const task = { title: 'Offline test', goal_md: 'Implement the change', created_by: 'owner' }
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'hitch-play-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 10000, stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'temporary', scripts: { verify: 'node -v' } }))
  git('add', 'package.json')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture')
  board = createBlackboard(join(root, 'board.sqlite'))
  mcp = await startBlackboardMcpServer(board)
  mode = 'normal'
  tokens.length = 0
  const manager = new WorktreeManager()
  options = { board, vault: vaultFixture(), repoRoot: root, snapshotsDir: join(root, '.runtime/snapshots'),
    worktreeManager: { createWorktree: manager.createWorktree.bind(manager),
      runVerify: (cwd, opts) => manager.runVerify(cwd, { ...opts, command: process.execPath, args: ['--run', 'verify'] }) },
    blackboardMcp: { ...mcp, issueToken(scope) {
      const token = mcp.issueToken(scope)
      tokens.push(token)
      return token
    } }, driverFactory: () => new AcpSessionDriver({ command: process.execPath,
      args: [fileURLToPath(new URL('./mock-acp.mjs', import.meta.url))], env: { HITCH_TEST_MODE: mode } }) }
})
afterEach(async () => {
  vi.restoreAllMocks()
  await mcp.close()
  board.close()
  rmSync(root, { recursive: true, force: true })
})
function tree(path: string) {
  return Object.fromEntries(readdirSync(path, { recursive: true, encoding: 'utf8' }).map(name => {
    const file = join(path, name), stat = lstatSync(file)
    return [name, [stat.mode, stat.isDirectory() ? null : readFileSync(file).toString('base64')]]
  }))
}
async function checkTokens() {
  for (const token of tokens) expect((await fetch(mcp.url, { headers: { Authorization: 'Bearer ' + token } })).status).toBe(401)
}
it('runs plan, rejection, revision, approval, code, verification and readonly review', async () => {
  const engine = new Orchestrator(options)
  let gates = 0
  const request = engine.approvalGate.requestApproval.bind(engine.approvalGate)
  vi.spyOn(engine.approvalGate, 'requestApproval').mockImplementation(data => {
    const pending = request(data)
    const reject = data.source === 'playbook_gate' && ++gates === 1
    queueMicrotask(() => engine.approvalGate.resolveApproval(pending.approval.id,
      reject ? { status: 'rejected', decisionNote: 'add tests' } : { status: 'approved' }))
    return pending
  })
  let beforeReview: ReturnType<typeof tree> | undefined
  const append = board.events.append.bind(board.events)
  vi.spyOn(board.events, 'append').mockImplementation(data => {
    if (data.event_type === 'stage_transition' && JSON.parse(data.payload_json).to === 'review')
      beforeReview = tree(board.tasks.getById(data.task_id!)!.worktree_path!)
    return append(data)
  })
  const done = await engine.runPlaybook(book, task)
  expect(done.status).toBe('completed')
  const runs = board.runs.listByTask(done.id)
  expect(runs.map(r => r.role_id)).toEqual(['planner','planner','coder','reviewer'])
  expect(board.artifacts.getLatestByKind(done.id, 'plan')?.version).toBe(2)
  expect(board.artifacts.getLatestByKind(done.id, 'test_log')?.content_md).toContain(process.version)
  const review = runs.at(-1)!
  expect(board.artifacts.getLatestByKind(done.id, 'review_report')).toMatchObject({ run_id: review.id, version: 1 })
  const signal = board.events.listAfterSeq({ taskId: done.id, afterSeq: 0 }).find(e => e.run_id === review.id && e.event_type === 'stage_signal')
  expect(JSON.parse(signal!.payload_json).outcome).toBe('ready_for_next')
  const cwd = done.worktree_path!
  expect(existsSync(join(cwd, '.agents/skills/review/SKILL.md'))).toBe(false)
  const after = tree(cwd)
  for (const file of ['review_report.md','review_report-v1.md']) {
    const name = join('.hitch', 'artifacts', file)
    expect(beforeReview).not.toHaveProperty([name])
    expect(readFileSync(join(cwd, name), 'utf8')).toBe('review_report content')
    delete after[name]
  }
  expect(after).toEqual(beforeReview)
  for (const run of runs) {
    expect(run).toMatchObject({ status: 'succeeded', external_session_id: 'local-session' })
    const snapshot = readFileSync(join(options.snapshotsDir, run.compiled_config_hash + '.json'), 'utf8')
    const { compiledConfigHash, ...config } = JSON.parse(snapshot)
    expect(computeConfigHash(config)).toBe(compiledConfigHash)
    expect(compiledConfigHash).toBe(run.compiled_config_hash)
    for (const token of tokens) expect(snapshot).not.toContain(token)
  }
  expect(tokens).toHaveLength(4)
  await checkTokens()
}, 20000)
it.each(['timeout_sec', 'max_turns', 'max_cost_usd'])('aborts and cleans up on %s', async limit => {
  mode = limit
  options.vault.roles.get('planner')!.permissions.limits.timeout_sec = limit === 'timeout_sec' ? 1 : 10
  await expect(new Orchestrator(options).runPlaybook(book, task)).rejects.toThrow(limit)
  const failed = board.tasks.list()[0]!
  expect(failed.status).toBe('failed')
  expect(board.runs.listByTask(failed.id)[0]).toMatchObject({ status: 'aborted', error_summary: 'Exceeded ' + limit })
  expect(tokens).toHaveLength(1)
  await checkTokens()
})
it.each([true, false])('handles a filtered MCP with required=%s', async required => {
  options.vault.registry.servers.search = { transport: 'stdio', command: 'search', scope: ['squad'],
    acp_passthrough: true, tool_filter: { allow: ['find'] } }
  options.vault.roles.get('planner')!.mcps.push({ id: 'search', required })
  const single = { ...book, stages: [{ ...book.stages[0]!, transitions: { ready_for_next: 'completed' } }] }
  const run = new Orchestrator(options).runPlaybook(single, task)
  if (required) await expect(run).rejects.toThrow('tool_filter')
  else {
    const done = await run
    expect(done.status).toBe('completed')
    expect(board.events.listAfterSeq({ taskId: done.id, afterSeq: 0 }).some(e => e.event_type === 'mcp_warning')).toBe(true)
  }
  await checkTokens()
})

it.each(['max_turns', 'max_cost_usd'])('enforces %s on streamed noninteractive CLI output', async limit => {
  const role = options.vault.roles.get('planner')!
  role.runtime.driver = 'pty_fallback'
  const update = limit === 'max_cost_usd' ? { sessionUpdate: 'usage_update', cost_usd: 0.6 } : { sessionUpdate: 'tool_call' }
  const script = join(root, 'stream-limit.cjs')
  writeFileSync(script, `for (let i = 0; i < 3; i++) console.log(${JSON.stringify(JSON.stringify(update))})
setInterval(() => {}, 1000)`)
  const run = PtyFallbackDriver.prototype.run
  vi.spyOn(PtyFallbackDriver.prototype, 'run').mockImplementation(function (this: PtyFallbackDriver, opts) {
    return run.call(this, opts.command === 'codex' ? { ...opts, command: process.execPath, args: [script] } : opts)
  })
  await expect(new Orchestrator(options).runPlaybook(book, task)).rejects.toThrow(limit)
  const aborted = board.runs.listByTask(board.tasks.list()[0]!.id)[0]!
  expect(aborted).toMatchObject({ status: 'aborted', driver_type: 'pty_fallback' })
  expect(tokens).toHaveLength(1)
  await checkTokens()
})

const gateBook = { ...book, initial_stage: 'gate', stages: [{ kind: 'approval_gate' as const, id: 'gate',
  action_summary: 'accept', on_approve: 'completed', on_reject: 'cancelled' }] }

it('starts a new transition budget when a completed task is explicitly requeued for revision', async () => {
  const row = board.tasks.create({ ...task, playbook_id: book.id, current_stage: 'gate' })
  board.events.append({ task_id: row.id, event_type: 'stage_transition', payload_json: '{"to":"completed"}' })
  const engine = new Orchestrator(options)
  const done = engine.runPlaybook({ ...gateBook, max_stage_transitions: 1 }, { taskId: row.id })
  engine.approvalGate.resolveApproval(board.approvals.listPending()[0]!.id, { status: 'approved' })
  expect((await done).status).toBe('completed')
})

it('resumes the persisted stage approval with its original ID', async () => {
  const row = board.tasks.create({ ...task, playbook_id: book.id, current_stage: 'gate', status: 'awaiting_approval' })
  const pending = board.approvals.createPending({ task_id: row.id, source: 'playbook_gate',
    action_summary: 'accept', payload_json: JSON.stringify({ stage: 'gate' }) })
  const engine = new Orchestrator(options)
  const done = engine.runPlaybook(gateBook, { taskId: row.id })
  expect(board.tasks.getById(row.id)?.status).toBe('awaiting_approval')
  expect(board.approvals.listPending()).toEqual([pending])
  engine.approvalGate.resolveApproval(pending.id, { status: 'approved' })
  expect((await done).status).toBe('completed')
  expect(board.events.listAfterSeq({ taskId: row.id, afterSeq: 0 }).map(e => e.event_type))
    .toEqual(['approval_decided', 'stage_transition'])
})

it('returns the externally cancelled task when its pending gate is later approved', async () => {
  const engine = new Orchestrator(options)
  const done = engine.runPlaybook(gateBook, task)
  const [pending] = board.approvals.listPending()
  const cancelled = board.tasks.updateStatus(pending!.task_id, 'cancelled')
  engine.approvalGate.resolveApproval(pending!.id, { status: 'approved' })

  expect(await done).toEqual(cancelled)
  expect(board.tasks.getById(cancelled.id)).toEqual(cancelled)
  expect(board.approvals.getById(pending!.id)?.status).toBe('approved')
  expect(board.events.listAfterSeq({ taskId: cancelled.id, afterSeq: 0 }).map(e => e.event_type))
    .toEqual(['approval_requested', 'approval_decided'])
})

it('expires the gate and persists cancellation before choosing a transition', async () => {
  const abort = new AbortController()
  const done = new Orchestrator(options).runPlaybook(gateBook, task, abort.signal)
  const [pending] = board.approvals.listPending()
  abort.abort(new Error('cancel gate'))
  await expect(done).rejects.toThrow('cancel gate')
  expect(board.approvals.getById(pending!.id)?.status).toBe('expired')
  expect(board.tasks.getById(pending!.task_id)?.status).toBe('cancelled')
  expect(board.events.listAfterSeq({ taskId: pending!.task_id, afterSeq: 0 }).map(e => e.event_type))
    .toEqual(['approval_requested', 'approval_decided'])
})

it('closes the session and revokes credentials before verify, warning once on unpriced usage', async () => {
  const manager = options.worktreeManager!
  let closed = false
  const factory = options.driverFactory!
  options.driverFactory = role => {
    const driver = factory(role)
    const close = driver.close.bind(driver), prompt = driver.prompt.bind(driver)
    driver.close = async () => { await close(); closed = true }
    driver.prompt = (text, handlers) => {
      for (const used of [1, 2]) handlers?.onUpdate?.({ sessionUpdate: 'usage_update', used, size: 100 })
      return prompt(text, handlers)
    }
    return driver
  }
  options.worktreeManager = { createWorktree: manager.createWorktree.bind(manager), async runVerify(cwd, opts) {
    expect(closed).toBe(true)
    expect(tokens).toHaveLength(1)
    await checkTokens()
    return manager.runVerify(cwd, opts)
  } }
  const single = { ...book, stages: [{ kind: 'role' as const, id: 'plan', role_id: 'planner',
    verify_after: true, transitions: { ready_for_next: 'completed' } }] }
  const done = await new Orchestrator(options).runPlaybook(single, task)
  expect(done.status).toBe('completed')
  expect(board.events.listAfterSeq({ taskId: done.id, afterSeq: 0 }).filter(e => e.event_type === 'cost_warning')).toHaveLength(1)
})

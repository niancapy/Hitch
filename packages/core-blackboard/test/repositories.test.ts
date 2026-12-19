import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openDatabase } from '../src/db.js'
import { ArtifactRepo, createBlackboard, type Blackboard } from '../src/index.js'

let root: string, board: Blackboard
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hitch-repos-'))
  board = createBlackboard(join(root, 'board.sqlite'))
})
afterEach(() => { board.close(); rmSync(root, { recursive: true, force: true }) })

it('persists tasks, runs, decisions and ordered task-specific event cursors', () => {
  const task = board.tasks.create({ title: 'Test', goal_md: 'Goal', created_by: 'owner' })
  expect(board.tasks.list()).toEqual([task])
  expect(board.tasks.updateStatus(task.id, 'running').status).toBe('running')
  expect(board.tasks.getById(task.id)?.status).toBe('running')
  const run = board.runs.start({ task_id: task.id, role_id: 'coder', node_id: 'local',
    driver_type: 'acp', compiled_config_hash: 'config' })
  expect(board.runs.getById(run.id)).toEqual(run)
  const done = board.runs.finish(run.id, { status: 'succeeded', cost_usd: 1.25 })
  expect(board.runs.listByTask(task.id)).toEqual([done])
  expect(done.ended_at).toBeGreaterThanOrEqual(run.started_at)
  const pending = board.approvals.createPending({ task_id: task.id, run_id: run.id,
    source: 'playbook_gate', action_summary: 'ship', payload_json: '{}' })
  expect(board.approvals.listPending()).toEqual([pending])
  const decision = board.approvals.decide(pending.id, { status: 'rejected', decision_note: 'revise' })
  expect(board.approvals.getById(pending.id)).toEqual(decision)
  expect(board.approvals.listPending()).toEqual([])
  expect(() => board.approvals.decide(pending.id, { status: 'approved' })).toThrow('Pending approval')
  const event = { event_type: 'decision', payload_json: '{}' }
  const first = board.events.append(event)
  const second = board.events.append({ ...event, task_id: task.id })
  board.events.append(event)
  expect(board.events.listAfterSeq({ afterSeq: first.seq, taskId: task.id })).toEqual([second])
  expect(board.events.listAfterSeq({ afterSeq: 0, limit: 1 })).toEqual([first])
})

it('reads only the latest stage signal for a run, including legacy or malformed payloads', () => {
  const { events } = board
  const signal = { task_id: 'task', run_id: 'run', event_type: 'stage_signal' }
  expect(events.stageSummary('run')).toBeUndefined()
  events.append({ ...signal, payload_json: '{"summary":"first"}' })
  events.append({ ...signal, payload_json: '{"outcome":"ready_for_next","summary":"latest"}' })
  events.append({ ...signal, run_id: 'other', payload_json: '{"summary":"other run"}' })
  events.append({ ...signal, event_type: 'stage_transition', payload_json: '{"summary":"transition"}' })
  expect(events.stageSummary('run')).toBe('latest')
  for (const payload_json of ['{}', 'null', '{"summary":42}', '{"summary":["text"]}', '{']) {
    events.append({ ...signal, payload_json })
    expect(events.stageSummary('run')).toBeUndefined()
  }
})

it('filters remote job history and locates legacy completions without a jobId', () => {
  const events = board.events
  const queued = events.append({ task_id: 't', event_type: 'remote_queued', payload_json: '{"jobId":"first"}' })
  events.append({ event_type: 'chat_session_message_chunk', payload_json: '{}' })
  const claimed = events.append({ task_id: 't', event_type: 'remote_claimed', payload_json: '{}' })
  const done = events.append({ task_id: 't', event_type: 'remote_completed', payload_json: '{"status":"succeeded"}' })
  expect(events.remoteHistory(0)).toEqual([queued, claimed, done])
  expect(events.remoteHistory(claimed.seq)).toEqual([done])
  expect(events.remoteCompletion('first')).toEqual(done)
  expect(events.remoteCompletion('missing')).toBeUndefined()
})

it('keeps versions and reports a failed mirror publication without committing the row', () => {
  const task = board.tasks.create({ title: 'T', goal_md: '', created_by: 'owner', worktree_path: root })
  const data = { task_id: task.id, kind: 'plan' as const, title: 'P', content_md: 'first', created_by_role: 'planner' }
  const first = board.artifacts.write(data)
  const second = board.artifacts.write({ ...data, content_md: 'second' })
  expect(second.version).toBe(2)
  expect(board.artifacts.getById(first.id)).toEqual(first)
  expect(board.artifacts.getLatestByKind(task.id, 'plan')).toEqual(second)
  const dir = join(root, '.hitch/artifacts')
  expect(['plan-v1.md', 'plan-v2.md', 'plan.md'].map(file => readFileSync(join(dir, file), 'utf8')))
    .toEqual(['first', 'second', 'second'])
  mkdirSync(join(dir, 'plan-v3.md'))
  expect(() => board.artifacts.write(data)).toThrow(/EEXIST/)
  expect(board.artifacts.listByTask(task.id)).toEqual([first, second])
  expect(readFileSync(join(dir, 'plan.md'), 'utf8')).toBe('second')
})

it.each(['nested/../mirror', 'mirror\0suffix'])('rejects unsafe worktree path %j before publishing', suffix => {
  const task = board.tasks.create({ title: 'T', goal_md: '', created_by: 'owner', worktree_path: `${root}/${suffix}` })
  expect(() => board.artifacts.write({ task_id: task.id, kind: 'plan', title: 'P', content_md: 'test', created_by_role: 'planner' }))
    .toThrow('Unsafe artifact worktree path')
  expect(board.artifacts.listByTask(task.id)).toEqual([])
})

it('restores mirrors after SQLite rejects COMMIT and permits the next write', () => {
  const task = board.tasks.create({ title: 'T', goal_md: '', created_by: 'owner', worktree_path: root })
  const data = { task_id: task.id, kind: 'plan' as const, title: 'P', content_md: 'one', created_by_role: 'planner' }
  const first = board.artifacts.write(data)
  const connection = openDatabase(join(root, 'board.sqlite'))
  try {
    connection.pragma('defer_foreign_keys = ON')
    expect(() => new ArtifactRepo(connection).write({ ...data, content_md: 'two', run_id: 'missing' }))
      .toThrow(/FOREIGN KEY constraint failed/)
  } finally { connection.close() }
  expect(board.artifacts.listByTask(task.id)).toEqual([first])
  const dir = join(root, '.hitch/artifacts')
  expect(readdirSync(dir).sort()).toEqual(['plan-v1.md', 'plan.md'])
  expect(readFileSync(join(dir, 'plan.md'), 'utf8')).toBe('one')
  expect(readFileSync(join(dir, 'plan-v1.md'), 'utf8')).toBe('one')
  expect(board.artifacts.write({ ...data, content_md: 'two' }).version).toBe(2)
  expect(readFileSync(join(dir, 'plan-v2.md'), 'utf8')).toBe('two')
  expect(readFileSync(join(dir, 'plan.md'), 'utf8')).toBe('two')
})

it('rejects pre-existing external symlinks at .hitch and .hitch/artifacts without touching targets', () => {
  const external = join(root, 'external')
  mkdirSync(join(external, 'artifacts'), { recursive: true })
  writeFileSync(join(external, 'plan.md'), 'outside-direct')
  writeFileSync(join(external, 'artifacts', 'plan.md'), 'outside-nested')

  const wtHitch = join(root, 'wt-hitch')
  mkdirSync(wtHitch)
  symlinkSync(external, join(wtHitch, '.hitch'), 'junction')
  const hitchTask = board.tasks.create({ title: 'T1', goal_md: '', created_by: 'owner', worktree_path: wtHitch })
  expect(() => board.artifacts.write({
    task_id: hitchTask.id, kind: 'plan', title: 'P', content_md: 'blocked', created_by_role: 'planner',
  })).toThrow('Artifact mirror directory must stay inside the worktree')
  expect(board.artifacts.listByTask(hitchTask.id)).toEqual([])
  expect(readdirSync(join(external, 'artifacts'))).toEqual(['plan.md'])
  expect(readFileSync(join(external, 'artifacts', 'plan.md'), 'utf8')).toBe('outside-nested')

  const wtArtifacts = join(root, 'wt-artifacts')
  mkdirSync(join(wtArtifacts, '.hitch'), { recursive: true })
  symlinkSync(external, join(wtArtifacts, '.hitch', 'artifacts'), 'junction')
  const artifactsTask = board.tasks.create({ title: 'T2', goal_md: '', created_by: 'owner', worktree_path: wtArtifacts })
  expect(() => board.artifacts.write({
    task_id: artifactsTask.id, kind: 'plan', title: 'P', content_md: 'blocked', created_by_role: 'planner',
  })).toThrow('Artifact mirror directory must stay inside the worktree')
  expect(board.artifacts.listByTask(artifactsTask.id)).toEqual([])
  expect(readdirSync(external).sort()).toEqual(['artifacts', 'plan.md'])
  expect(readFileSync(join(external, 'plan.md'), 'utf8')).toBe('outside-direct')
})

it('patches task and live run fields and rejects unknown columns and ended runs', () => {
  const task = board.tasks.create({ title: 'T', goal_md: '', created_by: 'owner' })
  const patch = { current_stage: 'plan', assigned_role_id: 'planner', branch_name: 'branch', worktree_path: root }
  expect(board.tasks.update(task.id, patch)).toMatchObject({ ...patch, title: 'T' })
  expect(() => board.tasks.update('missing', patch)).toThrow('Task not found')
  expect(() => board.tasks.update(task.id, { ...patch, id: 'other' } as typeof patch)).toThrow()
  const run = board.runs.start({ task_id: task.id, role_id: 'planner', node_id: 'local', driver_type: 'acp', compiled_config_hash: 'hash' })
  expect(board.runs.update(run.id, { external_session_id: 'session', status: 'paused' })).toMatchObject({ external_session_id: 'session', status: 'paused' })
  expect(board.runs.update(run.id, { status: 'running' }).external_session_id).toBe('session')
  board.runs.finish(run.id, { status: 'succeeded' })
  expect(() => board.runs.update(run.id, { status: 'paused' })).toThrow('already ended')
})

it('lists runs and approvals with since, status, and limit filters in descending order', () => {
  const task = board.tasks.create({ title: 'Scan', goal_md: 'Goal', created_by: 'owner' })
  const baseRun = { task_id: task.id, role_id: 'coder', node_id: 'local', driver_type: 'acp', compiled_config_hash: 'h1' }
  const first = board.runs.finish(board.runs.start(baseRun).id, { status: 'succeeded', cost_usd: 0.1 })
  const second = board.runs.finish(board.runs.start({ ...baseRun, role_id: 'reviewer' }).id, {
    status: 'failed', cost_usd: 2.5, error_summary: 'boom',
  })
  const third = board.runs.finish(board.runs.start(baseRun).id, { status: 'aborted', error_summary: 'timeout' })

  const allRuns = board.runs.list()
  expect(allRuns).toHaveLength(3)
  expect(allRuns.map(r => r.id)).toEqual(
    [first, second, third].sort((a, b) => b.started_at - a.started_at || b.id.localeCompare(a.id)).map(r => r.id),
  )
  expect(board.runs.list({ statuses: ['failed', 'aborted'] }).map(r => r.id).sort()).toEqual([second.id, third.id].sort())
  expect(board.runs.list({ statuses: [] })).toEqual([])
  expect(board.runs.list({ limit: 1 })).toHaveLength(1)
  expect(board.runs.list({ since: third.started_at + 10000 })).toEqual([])

  const a1 = board.approvals.createPending({
    task_id: task.id, run_id: second.id, source: 'playbook_gate', action_summary: 'deploy', payload_json: '{}',
  })
  const rejected = board.approvals.decide(a1.id, { status: 'rejected', decision_note: 'missing tests' })
  const a2 = board.approvals.createPending({
    task_id: task.id, run_id: third.id, source: 'acp_permission', action_summary: 'rm', payload_json: '{}',
  })
  const approved = board.approvals.decide(a2.id, { status: 'approved', decision_note: 'ok' })
  const pending = board.approvals.createPending({
    task_id: task.id, source: 'main_agent_tool', action_summary: 'wait', payload_json: '{}',
  })

  expect(board.approvals.list({ status: 'rejected' })).toEqual([rejected])
  expect(board.approvals.list({ status: 'approved' })).toEqual([approved])
  expect(board.approvals.list({ status: 'pending' })).toEqual([pending])
  expect(board.approvals.list({ limit: 2 })).toHaveLength(2)
  expect(board.approvals.list({ since: pending.created_at + 10000 })).toEqual([])
})

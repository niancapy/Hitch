import { loadVault } from '@hitch/core-assets'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { createBlackboard, type Blackboard } from '@hitch/core-blackboard'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ApprovalGate } from '../src/index.js'
import { vaultFixture } from './fixtures.js'

let root: string, board: Blackboard, gate: ApprovalGate, taskId: string, runId: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hitch-gate-'))
  board = createBlackboard(join(root, 'db'))
  taskId = board.tasks.create({ title: 'plan', goal_md: '', created_by: 'owner' }).id
  runId = board.runs.start({ task_id: taskId, role_id: 'coder', driver_type: 'acp', node_id: 'local', compiled_config_hash: 'hash' }).id
  gate = new ApprovalGate(board)
})
afterEach(() => { board.close(); rmSync(root, { recursive: true, force: true }) })
it.each(['approved', 'rejected'] as const)('persists and wakes a %s playbook gate', async status => {
  const req = gate.requestApproval({ taskId, source: 'playbook_gate', actionSummary: 'review', payload: {} })
  expect(board.tasks.getById(taskId)?.status).toBe('awaiting_approval')
  gate.resolveApproval(req.approval.id, { status, decisionNote: 'feedback' })
  expect(await req.waitForDecision()).toMatchObject({ status, decision_note: 'feedback' })
  expect(board.events.listAfterSeq({ taskId, afterSeq: 0 }).map(e => e.event_type)).toEqual(['approval_requested','approval_decided'])
})
const role = vaultFixture().roles.get('coder')!
const request = (action: string) => ({ sessionId: 's', toolCall: { toolCallId: 't', action },
  options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' as const }, { optionId: 'no', name: 'Reject', kind: 'reject_once' as const }] })
it('automatically allows a matching read and cancels an unknown action', async () => {
  expect(await gate.permission(role, taskId, runId, request('read_file:README.md'))).toBe('yes')
  expect(await gate.permission(role, taskId, runId, request('unknown'))).toBeNull()
  expect(board.approvals.listPending()).toEqual([])
})
it.each(['approved', 'rejected', 'expired'] as const)('bridges %s ACP decisions and resumes the run', async status => {
  const signal = status === 'expired' ? AbortSignal.timeout(15) : undefined
  const result = gate.permission(role, taskId, runId, request('shell:git status'), signal)
  const pending = board.approvals.listPending()[0]!
  expect(board.runs.getById(runId)?.status).toBe('paused')
  if (status !== 'expired') gate.resolveApproval(pending.id, { status, decisionNote: 'reviewed' })
  expect(await result).toBe(status === 'approved' ? 'yes' : 'no')
  expect(board.approvals.getById(pending.id)?.status).toBe(status)
  expect(board.runs.getById(runId)?.status).toBe('running')
})
it('expires a timed request and releases its waiter', async () => {
  const result = gate.requestApproval({ taskId, source: 'playbook_gate', actionSummary: 'review', payload: {}, timeoutMs: 10 })
  expect((await result.waitForDecision()).status).toBe('expired')
})

it.each(['completed', 'failed', 'cancelled'] as const)('preserves a %s task when deciding its last approval', status => {
  const { approval } = gate.requestApproval({ taskId, source: 'playbook_gate', actionSummary: 'review', payload: {} })
  board.tasks.updateStatus(taskId, status)
  gate.resolveApproval(approval.id, { status: 'rejected' })
  expect(board.tasks.getById(taskId)?.status).toBe(status)
})

it('applies the shipped reviewer policy to diff and Blackboard permissions', async () => {
  const reviewer = loadVault(fileURLToPath(new URL('../../../vault/', import.meta.url))).roles.get('reviewer')!
  for (const action of ['shell:git diff', 'mcp:_hitch_blackboard:blackboard_get_context'])
    expect(await gate.permission(reviewer, taskId, runId, request(action))).toBe('yes')
  expect(board.approvals.listPending()).toEqual([])
})

import { expect, it } from 'vitest'
import { ApprovalSchema, ArtifactSchema, EventRecordSchema, RunSchema, TaskSchema } from '../src/index.js'

it('parses queued tasks with nullable assignments and checks task status', () => {
  const task = { id: 't', parent_task_id: null, title: 'Review', goal_md: 'Review changes',
    playbook_id: null, current_stage: 'init', status: 'queued', assigned_role_id: null,
    repo_path: null, worktree_path: null, branch_name: null, created_by: 'main', created_at: 1, updated_at: 1 }
  expect(TaskSchema.parse(task)).toEqual(task)
  expect(TaskSchema.safeParse({ ...task, status: 'succeeded' }).success).toBe(false)
})

it('parses running sessions and checks run status', () => {
  const run = { id: 'r', task_id: 't', role_id: 'coder', node_id: 'local', driver_type: 'acp',
    cli_preset: 'codex', external_session_id: null, compiled_config_hash: 'a'.repeat(64),
    status: 'running', usage_json: null, cost_usd: 0, error_summary: null, started_at: 1, ended_at: null }
  expect(RunSchema.parse(run)).toEqual(run)
  expect(RunSchema.safeParse({ ...run, status: 'queued' }).success).toBe(false)
})

it('parses versioned artifacts and checks their kind', () => {
  const artifact = { id: 'a', task_id: 't', run_id: null, kind: 'plan', title: 'Plan',
    content_md: 'Steps', metadata_json: null, version: 1, created_by_role: 'main', created_at: 1 }
  expect(ArtifactSchema.parse(artifact)).toEqual(artifact)
  expect(ArtifactSchema.safeParse({ ...artifact, kind: 'log' }).success).toBe(false)
})

it('parses approval decisions and checks both source and status', () => {
  const approval = { id: 'p', task_id: 't', run_id: null, source: 'playbook_gate', action_summary: 'Review',
    payload_json: '{}', status: 'rejected', decision_note: 'Revise', decided_via: 'cli', created_at: 1, decided_at: 2 }
  expect(ApprovalSchema.parse(approval)).toEqual(approval)
  expect(ApprovalSchema.safeParse({ ...approval, payload_json: null }).success).toBe(false)
  expect(ApprovalSchema.safeParse({ ...approval, source: 'user' }).success).toBe(false)
  expect(ApprovalSchema.safeParse({ ...approval, status: 'queued' }).success).toBe(false)
})

it('requires an integer sequence and serialized payload for events', () => {
  const event = { seq: 1, task_id: null, run_id: null, event_type: 'start', payload_json: '{}', created_at: 1 }
  expect(EventRecordSchema.parse(event)).toEqual(event)
  expect(EventRecordSchema.safeParse({ ...event, seq: 1.2 }).success).toBe(false)
  expect(EventRecordSchema.safeParse({ ...event, payload_json: null }).success).toBe(false)
})

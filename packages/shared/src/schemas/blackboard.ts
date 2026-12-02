import { z } from 'zod'

export const TaskStatusSchema = z.enum([
  'queued', 'running', 'awaiting_approval', 'blocked', 'completed', 'failed', 'cancelled',
])
export const RunStatusSchema = z.enum(['starting', 'running', 'paused', 'succeeded', 'failed', 'aborted'])
export const ArtifactKindSchema = z.enum([
  'plan', 'diff_summary', 'review_report', 'handoff_note', 'test_log', 'file_ref',
])
export const ApprovalSourceSchema = z.enum(['acp_permission', 'playbook_gate', 'main_agent_tool'])
export const ApprovalStatusSchema = z.enum(['pending', 'approved', 'rejected', 'expired'])

const text = z.string()
const nullableText = text.nullable()
const integer = z.int()

export const TaskSchema = z.strictObject({
  id: text,
  parent_task_id: nullableText,
  title: text,
  goal_md: text,
  playbook_id: nullableText,
  current_stage: text,
  status: TaskStatusSchema,
  assigned_role_id: nullableText,
  repo_path: nullableText,
  worktree_path: nullableText,
  branch_name: nullableText,
  created_by: text,
  created_at: integer,
  updated_at: integer,
})

export const RunSchema = z.strictObject({
  id: text,
  task_id: text,
  role_id: text,
  node_id: text,
  driver_type: text,
  cli_preset: nullableText,
  external_session_id: nullableText,
  compiled_config_hash: text,
  status: RunStatusSchema,
  usage_json: nullableText,
  cost_usd: z.number().nullable(),
  error_summary: nullableText,
  started_at: integer,
  ended_at: integer.nullable(),
})

export const ArtifactSchema = z.strictObject({
  id: text,
  task_id: text,
  run_id: nullableText,
  kind: ArtifactKindSchema,
  title: text,
  content_md: text,
  metadata_json: nullableText,
  version: integer,
  created_by_role: text,
  created_at: integer,
})

export const ApprovalSchema = z.strictObject({
  id: text,
  task_id: text,
  run_id: nullableText,
  source: ApprovalSourceSchema,
  action_summary: text,
  payload_json: nullableText,
  status: ApprovalStatusSchema,
  decision_note: nullableText,
  decided_via: nullableText,
  created_at: integer,
  decided_at: integer.nullable(),
})

export const EventRecordSchema = z.strictObject({
  seq: integer,
  task_id: nullableText,
  run_id: nullableText,
  event_type: text,
  payload_json: text,
  created_at: integer,
})

export type TaskStatus = z.infer<typeof TaskStatusSchema>
export type RunStatus = z.infer<typeof RunStatusSchema>
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>
export type ApprovalSource = z.infer<typeof ApprovalSourceSchema>
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>
export type Task = z.infer<typeof TaskSchema>
export type Run = z.infer<typeof RunSchema>
export type Artifact = z.infer<typeof ArtifactSchema>
export type Approval = z.infer<typeof ApprovalSchema>
export type EventRecord = z.infer<typeof EventRecordSchema>

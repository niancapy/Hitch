import type { Blackboard } from '@hitch/core-blackboard'
import { evaluatePermission, selectPermissionOption, type PromptHandlers } from '@hitch/core-drivers'
import type { Role, Approval } from '@hitch/shared'
import { z } from 'zod'

const input = z.strictObject({ taskId: z.string(), runId: z.string().optional(),
  source: z.enum(['playbook_gate', 'acp_permission']), actionSummary: z.string().min(1), payload: z.json(),
  timeoutMs: z.int().positive().max(2147483647).optional(), signal: z.instanceof(AbortSignal).optional() })
const decision = z.strictObject({ status: z.enum(['approved', 'rejected', 'expired']),
  decisionNote: z.string().optional(), decidedVia: z.string().optional() })
type Request = Parameters<NonNullable<PromptHandlers['onPermission']>>[0]

export class ApprovalGate {
  private waiters = new Map<string, Set<(row: Approval) => void>>()
  constructor(private board: Blackboard) {}

  isWaiting(id: string) { return this.waiters.has(id) }

  suspendPlaybookGates() {
    for (const row of this.board.approvals.listPending()) {
      if (row.source !== 'playbook_gate') continue
      this.waiters.get(row.id)?.forEach(wake => wake(row))
      this.waiters.delete(row.id)
    }
  }

  requestApproval(data: z.input<typeof input>) {
    const { taskId, runId, source, actionSummary, payload, timeoutMs, signal } = input.parse(data)
    signal?.throwIfAborted()
    if (runId && this.board.runs.getById(runId)?.task_id !== taskId) throw new Error('Run scope mismatch')
    if (runId) this.board.runs.update(runId, { status: 'paused' })
    const stage = source === 'playbook_gate' ? z.object({ stage: z.string() }).safeParse(payload) : undefined
    let approval = stage?.success ? this.board.approvals.listPending().find(row =>
      row.task_id === taskId && row.source === source && JSON.parse(row.payload_json)?.stage === stage.data.stage) : undefined
    if (!approval) {
      approval = this.board.approvals.createPending({ task_id: taskId, run_id: runId ?? null, source,
        action_summary: actionSummary, payload_json: JSON.stringify(payload) })
      this.board.tasks.updateStatus(taskId, 'awaiting_approval')
      this.board.events.append({ task_id: taskId, run_id: runId ?? null, event_type: 'approval_requested',
        payload_json: JSON.stringify({ approval_id: approval.id, source }) })
    }
    const id = approval.id
    const expire = () => this.resolveApproval(id, { status: 'expired' })
    const promise = new Promise<Approval>(resolve => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(expire, timeoutMs)
      signal?.addEventListener('abort', expire, { once: true })
      const listeners = this.waiters.get(id) ?? new Set<(row: Approval) => void>()
      this.waiters.set(id, listeners)
      listeners.add(row => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', expire)
        resolve(row)
      })
    })
    return { approval, waitForDecision: () => promise }
  }

  resolveApproval(id: string, data: z.input<typeof decision>) {
    const { status, decisionNote, decidedVia } = decision.parse(data)
    const row = this.board.approvals.decide(id, { status, decision_note: decisionNote ?? null, decided_via: decidedVia ?? null })
    const pending = this.board.approvals.listPending().filter(item => item.task_id === row.task_id)
    if (row.run_id && !pending.some(item => item.run_id === row.run_id)) this.board.runs.update(row.run_id, { status: 'running' })
    if (!pending.length && this.board.tasks.getById(row.task_id)!.status === 'awaiting_approval') this.board.tasks.updateStatus(row.task_id, 'running')
    this.board.events.append({ task_id: row.task_id, run_id: row.run_id, event_type: 'approval_decided',
      payload_json: JSON.stringify({ approval_id: id, status, decision_note: row.decision_note }) })
    this.waiters.get(id)?.forEach(wake => wake(row))
    this.waiters.delete(id)
    return row
  }

  async permission(role: Role, taskId: string, runId: string, request: Request, signal?: AbortSignal) {
    const parsed = z.string().regex(/^(shell|read_file|write_file|edit_file|delete_file|apply_patch|mcp):[^\r\n]+$/).safeParse(request.toolCall.action)
    const action = parsed.success ? parsed.data : undefined
    let option: string | null = null
    let note: string | null = null
    if (action) {
      const result = evaluatePermission(role.permissions, action)
      if (result.decision === 'auto_approve') option = selectPermissionOption(result, request)
      else {
        const approval = await this.requestApproval({ taskId, runId, source: 'acp_permission',
          actionSummary: action, payload: { toolCallId: request.toolCall.toolCallId }, signal }).waitForDecision()
        note = approval.decision_note
        const kind = approval.status === 'approved' ? 'allow_once' : 'reject_once'
        option = request.options.find(item => item.kind === kind)?.optionId ?? null
      }
    }
    this.board.events.append({ task_id: taskId, run_id: runId ?? null, event_type: 'permission_decided',
      payload_json: JSON.stringify({ action, option, decision_note: note }) })
    return option
  }
}

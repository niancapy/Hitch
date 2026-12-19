import type { Approval } from '@hitch/shared'

interface DispatchGoal { title: string; goalMd: string; createdBy?: string; cwd?: string }
interface DispatchResult { taskId: string; status: string; currentStage: string }
export interface SquadDispatcher {
  dispatchPlaybook(input: DispatchGoal & { playbookId: string }): Promise<DispatchResult>
  dispatchRole?(input: DispatchGoal & { roleId: string }): Promise<DispatchResult>
}
export interface MainToolApprovalHandler {
  requestApproval(input: { taskId?: string; actionSummary: string; payload: Record<string, unknown> }):
    Promise<{ status: 'approved' | 'rejected' | 'expired'; decisionNote?: string | null }>
}
export interface SquadApprovalController {
  listPending(): Promise<Approval[]> | Approval[]
  decide(approvalId: string, input: { status: 'approved' | 'rejected'; decisionNote?: string; decidedVia?: string }):
    Promise<Approval> | Approval
}

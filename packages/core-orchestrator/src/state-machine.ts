import { terminal, type Playbook, type Stage } from './playbook.js'

type Outcome = 'ready_for_next' | 'needs_human_input' | 'blocked' | 'approved' | 'rejected' | 'expired'
export function nextStage(book: Playbook, stage: Stage, outcome: Outcome, transitions: number, note?: string) {
  if (transitions >= book.max_stage_transitions)
    return { kind: 'terminal' as const, target: 'failed' as const, note: 'Exceeded max_stage_transitions' }
  let target: string
  if (stage.kind === 'role' && (outcome === 'ready_for_next' || outcome === 'needs_human_input' || outcome === 'blocked')) {
    target = stage.transitions[outcome] ?? 'blocked'
  } else if (stage.kind === 'approval_gate' && (outcome === 'approved' || outcome === 'rejected' || outcome === 'expired')) {
    target = outcome === 'approved' ? stage.on_approve : outcome === 'rejected' ? stage.on_reject : 'blocked'
  } else throw new Error('Invalid outcome for stage ' + stage.id)
  const end = terminal.safeParse(target)
  return end.success ? { kind: 'terminal' as const, target: end.data, note } :
    { kind: 'stage' as const, target, note }
}

import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const style = cva('inline-flex w-fit max-w-full items-center gap-1 rounded-md border px-1.5 text-xs tabular-nums', {
  variants: {
    variant: {
      default: 'border-border bg-selected text-foreground',
      secondary: 'bg-secondary text-secondary-foreground',
      outline: 'border-input',
      subtle: 'border-border/60',
    },
  },
  defaultVariants: { variant: 'subtle' },
})
const tones: Record<string, string> = {
  done: 'text-done',
  running: 'text-running',
  reviewing: 'text-review',
  blocked: 'text-warning',
  failed: 'text-destructive',
  todo: 'text-foreground before:bg-transparent before:border',
  backlog: 'text-muted-foreground before:bg-transparent before:border before:border-dashed',
  cancelled: 'text-muted-foreground before:h-px before:rounded-none',
}
const aliases: Record<string, string> = {
  online: 'done',
  completed: 'done',
  succeeded: 'done',
  approved: 'done',
  in_progress: 'running',
  starting: 'running',
  main_agent_tool: 'running',
  diff_summary: 'running',
  paused: 'blocked',
  queued: 'blocked',
  changes_requested: 'blocked',
  awaiting_approval: 'blocked',
  playbook_gate: 'blocked',
  in_review: 'reviewing',
  acp_permission: 'reviewing',
  review_report: 'reviewing',
  rejected: 'failed',
  aborted: 'cancelled',
}
export function Badge({
  tone,
  className,
  variant,
  ...props
}: React.ComponentProps<'span'> & VariantProps<typeof style> & { tone?: string }) {
  return (
    <span
      data-tone={tone}
      className={cn(
        style({ variant }),
        tone && 'border-current/20 bg-current/5 before:size-1.5 before:rounded-full before:bg-current',
        tone && (tones[aliases[tone] ?? tone] ?? 'text-muted-foreground'),
        className,
      )}
      {...props}
    />
  )
}

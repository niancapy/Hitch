import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const style = cva('inline-flex w-fit max-w-full items-center gap-1 rounded-md border px-1.5 text-[11px]', {
  variants: {
    variant: {
      default: 'bg-primary text-primary-foreground',
      secondary: 'bg-secondary text-secondary-foreground',
      outline: 'border-input',
      subtle: 'border-border/60',
    },
  },
  defaultVariants: { variant: 'subtle' },
})
const tones: Record<string, string> = {
  online: 'text-emerald-700 dark:text-emerald-300',
  running: 'text-sky-700 dark:text-sky-300',
  paused: 'text-amber-800 dark:text-amber-300',
  failed: 'text-destructive',
  blocked: 'text-orange-800 dark:text-orange-300',
  acp_permission: 'text-violet-700 dark:text-violet-300',
}
const aliases: Record<string, string> = {
  completed: 'online',
  succeeded: 'online',
  starting: 'running',
  main_agent_tool: 'running',
  diff_summary: 'running',
  awaiting_approval: 'paused',
  playbook_gate: 'paused',
  review_report: 'acp_permission',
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

import { cn } from '../../lib/utils'
export function Textarea({
  borderless,
  className,
  ...props
}: React.ComponentProps<'textarea'> & { borderless?: boolean }) {
  return <textarea className={cn('field', borderless && 'borderless', className)} {...props} />
}

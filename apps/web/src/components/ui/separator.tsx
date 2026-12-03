import { cn } from '../../lib/utils'
export function Separator({
  vertical = false,
  className,
  ...props
}: React.ComponentProps<'div'> & { vertical?: boolean }) {
  return (
    <div
      role="separator"
      aria-orientation={vertical ? 'vertical' : 'horizontal'}
      className={cn('shrink-0 bg-border/60', vertical ? 'w-px self-stretch' : 'h-px w-full', className)}
      {...props}
    />
  )
}

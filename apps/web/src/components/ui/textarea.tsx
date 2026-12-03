import { cn } from '../../lib/utils'
export function Textarea({
  borderless,
  className,
  ...props
}: React.ComponentProps<'textarea'> & { borderless?: boolean }) {
  return (
    <textarea
      className={cn(
        'w-full rounded-md border border-input bg-background px-2.5 py-1.5 placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring',
        borderless &&
          'field-sizing-content max-h-40 min-h-15 resize-none border-0 focus-visible:outline-none focus-visible:ring-0',
        className,
      )}
      {...props}
    />
  )
}

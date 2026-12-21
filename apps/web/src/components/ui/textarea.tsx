import { cn } from '../../lib/utils'
export function Textarea({
  borderless,
  className,
  ...props
}: React.ComponentProps<'textarea'> & { borderless?: boolean }) {
  return (
    <textarea
      className={cn(
        'w-full min-w-0 rounded-md border border-input bg-background px-2 py-1.5 placeholder:text-muted-foreground focus-visible:border-ring',
        borderless &&
          'field-sizing-content max-h-40 min-h-12 resize-none border-0 bg-transparent focus-visible:outline-none',
        className,
      )}
      {...props}
    />
  )
}

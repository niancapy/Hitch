import { cn } from '../../lib/utils'
export function Input({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      className={cn(
        'w-full rounded-md border border-input bg-background px-2.5 py-1.5 placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring h-9',
        className,
      )}
      {...props}
    />
  )
}

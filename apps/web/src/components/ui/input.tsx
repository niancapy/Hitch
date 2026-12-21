import { cn } from '../../lib/utils'
export function Input({ className, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      className={cn(
        'h-8 w-full min-w-0 rounded-md border border-input bg-background px-2 text-[13px] placeholder:text-muted-foreground focus-visible:border-ring max-lg:h-11',
        className,
      )}
      {...props}
    />
  )
}

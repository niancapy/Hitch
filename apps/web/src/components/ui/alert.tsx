import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const style = cva('rounded-md border px-3 py-2 break-words [&_button]:underline', {
  variants: {
    variant: {
      default: 'border-border bg-card text-card-foreground',
      warning: 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300',
      destructive: 'border-destructive/25 bg-destructive/5 text-destructive',
    },
  },
  defaultVariants: { variant: 'destructive' },
})
export function Alert({
  variant,
  className,
  children,
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof style>) {
  return children ? (
    <div role="alert" className={cn(style({ variant }), className)} {...props}>
      {children}
    </div>
  ) : null
}

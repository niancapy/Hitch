import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const style = cva('rounded-md border px-3 py-2 break-words [&_button]:underline', {
  variants: {
    variant: {
      default: 'border-border bg-card text-card-foreground',
      warning: 'border-warning/30 bg-warning/10 text-foreground',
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

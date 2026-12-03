import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const variants = cva(
  'inline-flex shrink-0 items-center justify-center gap-2 rounded-md text-[13px] font-medium focus-visible:ring-ring max-lg:min-h-11',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/90',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
        outline: 'border border-input bg-background hover:bg-accent',
        ghost: 'hover:bg-accent hover:text-accent-foreground',
        destructive: 'bg-destructive text-destructive-foreground',
      },
      size: { default: 'h-9 px-3', sm: 'h-8 px-2', icon: 'size-8 max-lg:min-w-11' },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
)
export function Button({
  variant,
  size,
  asChild,
  className,
  ...props
}: React.ComponentProps<'button'> & VariantProps<typeof variants> & { asChild?: boolean }) {
  const Tag = asChild ? Slot : 'button'
  return <Tag type="button" className={cn(variants({ variant, size }), className)} {...props} />
}

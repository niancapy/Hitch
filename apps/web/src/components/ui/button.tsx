import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '../../lib/utils'
const variants = cva('btn', {
  variants: {
    variant: {
      default: 'primary',
      secondary: 'secondary',
      outline: 'outline',
      ghost: 'ghost',
      destructive: 'danger',
    },
    size: { default: 'h-9', sm: 'h-8', icon: 'h-8 w-8 p-0' },
  },
  defaultVariants: { variant: 'default', size: 'default' },
})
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

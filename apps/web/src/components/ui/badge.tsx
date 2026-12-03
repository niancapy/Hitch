import { cva, type VariantProps } from 'class-variance-authority'
const style = cva('badge', {
  variants: { variant: { default: 'primary', secondary: 'secondary', outline: 'outline', subtle: 'subtle' } },
  defaultVariants: { variant: 'subtle' },
})
export function Badge({
  children,
  variant,
  tone,
}: React.PropsWithChildren<VariantProps<typeof style> & { tone?: string }>) {
  return (
    <span className={style({ variant })} data-tone={tone}>
      {children}
    </span>
  )
}

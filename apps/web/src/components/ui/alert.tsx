import { cva, type VariantProps } from 'class-variance-authority'
const style = cva('alert', {
  variants: { variant: { default: '', warning: 'warning', destructive: 'error' } },
  defaultVariants: { variant: 'destructive' },
})
export function Alert({ children, variant }: React.PropsWithChildren<VariantProps<typeof style>>) {
  return children ? (
    <div role="alert" className={style({ variant })}>
      {children}
    </div>
  ) : null
}

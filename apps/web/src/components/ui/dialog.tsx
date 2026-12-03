import { cn } from '../../lib/utils'
import * as Primitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
export const Dialog = Primitive.Root
export const DialogTitle = Primitive.Title
export const DialogTrigger = Primitive.Trigger
export const DialogHeader = (props: React.ComponentProps<'header'>) => <header {...props} />
export const DialogFooter = ({ className, ...props }: React.ComponentProps<'footer'>) => (
  <footer className={cn('flex items-center gap-2', className)} {...props} />
)
export function DialogContent({
  children,
  sheet = false,
  className,
  ...props
}: React.ComponentProps<typeof Primitive.Content> & { sheet?: boolean }) {
  return (
    <Primitive.Portal>
      <Primitive.Overlay className="fixed inset-0 z-10 bg-black/35" />
      <Primitive.Content
        aria-describedby={undefined}
        {...props}
        className={cn(
          'fixed z-20 overflow-auto border border-border/60 bg-popover p-6 text-popover-foreground shadow-lg [&_form]:mt-4 [&_h2]:mb-4',
          sheet
            ? 'inset-y-0 right-0 w-full lg:max-w-md'
            : 'left-1/2 top-1/2 max-h-[90dvh] w-[min(440px,94vw)] -translate-1/2 rounded-lg',
          className,
        )}
      >
        <Primitive.Close aria-label="关闭" className="absolute top-4 right-4 p-1.5">
          <X />
        </Primitive.Close>
        {children}
      </Primitive.Content>
    </Primitive.Portal>
  )
}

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
      <Primitive.Overlay className="fixed inset-0 z-40 bg-black/35 dark:bg-black/55" />
      <Primitive.Content
        aria-describedby={undefined}
        {...props}
        className={cn(
          'fixed z-50 overflow-auto border-border bg-popover p-4 text-popover-foreground shadow-xl [&_form]:mt-3 [&>h2]:mb-3 [&>h2]:pr-8 [&>h2]:text-[15px]',
          sheet
            ? 'inset-y-0 w-full lg:max-w-md'
            : 'left-1/2 top-1/2 max-h-[90dvh] w-[min(440px,94vw)] -translate-1/2 rounded-lg border',
          className,
        )}
      >
        <Primitive.Close aria-label="关闭" className="absolute top-2 right-2 grid size-8 place-items-center rounded-md text-muted-foreground hover:bg-hover hover:text-foreground max-lg:size-11">
          <X />
        </Primitive.Close>
        {children}
      </Primitive.Content>
    </Primitive.Portal>
  )
}

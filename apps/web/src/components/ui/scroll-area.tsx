import { cn } from '../../lib/utils'
import * as Scroll from '@radix-ui/react-scroll-area'
export function ScrollArea({ children, className, ...props }: React.ComponentProps<typeof Scroll.Root>) {
  return (
    <Scroll.Root className={cn('min-h-0 flex-1 overflow-hidden', className)} {...props}>
      <Scroll.Viewport className="h-full w-full">{children}</Scroll.Viewport>
      <Scroll.Scrollbar orientation="vertical" className="w-1.5">
        <Scroll.Thumb className="rounded-full bg-current opacity-20" />
      </Scroll.Scrollbar>
    </Scroll.Root>
  )
}

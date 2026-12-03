import * as Scroll from '@radix-ui/react-scroll-area'
export function ScrollArea({ children }: React.PropsWithChildren) {
  return (
    <Scroll.Root className="scroll">
      <Scroll.Viewport className="h-full w-full">{children}</Scroll.Viewport>
      <Scroll.Scrollbar orientation="vertical" className="w-1.5">
        <Scroll.Thumb className="rounded-full bg-current opacity-20" />
      </Scroll.Scrollbar>
    </Scroll.Root>
  )
}

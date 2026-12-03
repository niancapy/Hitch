import * as Primitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
export const Dialog = Primitive.Root
export const DialogTitle = Primitive.Title
export const DialogTrigger = Primitive.Trigger
export const DialogHeader = (props: React.ComponentProps<'header'>) => <header {...props} />
export const DialogFooter = (props: React.ComponentProps<'footer'>) => <footer className="row" {...props} />
export function DialogContent({ children, sheet = false }: React.PropsWithChildren<{ sheet?: boolean }>) {
  return (
    <Primitive.Portal>
      <Primitive.Overlay className="overlay" />
      <Primitive.Content aria-describedby={undefined} className={sheet ? 'panel sheet' : 'panel modal'}>
        <Primitive.Close aria-label="关闭" className="close">
          <X />
        </Primitive.Close>
        {children}
      </Primitive.Content>
    </Primitive.Portal>
  )
}

import { DialogContent } from './dialog'
import { cn } from '../../lib/utils'
export { Dialog as Sheet, DialogTitle as SheetTitle } from './dialog'
export const SheetContent = ({ side = 'right', className, ...props }:
  React.ComponentProps<typeof DialogContent> & { side?: 'left' | 'right' }) => (
  <DialogContent {...props} sheet className={cn(side === 'left' ? 'left-0 border-r' : 'right-0 border-l', className)} />
)

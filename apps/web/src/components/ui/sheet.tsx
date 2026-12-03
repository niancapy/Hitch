import { DialogContent } from './dialog'
export { Dialog as Sheet, DialogTitle as SheetTitle } from './dialog'
export const SheetContent = (props: React.ComponentProps<typeof DialogContent>) => (
  <DialogContent {...props} sheet />
)

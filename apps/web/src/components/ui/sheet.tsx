import { DialogContent } from './dialog'
export { Dialog as Sheet, DialogTitle as SheetTitle } from './dialog'
export const SheetContent = ({ children }: React.PropsWithChildren) => (
  <DialogContent sheet>{children}</DialogContent>
)

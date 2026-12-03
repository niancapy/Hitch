import * as Primitive from '@radix-ui/react-tabs'
import { cn } from '../../lib/utils'
export const Tabs = Primitive.Root
export const TabsList = ({ className, ...props }: React.ComponentProps<typeof Primitive.List>) => (
  <Primitive.List className={cn('flex w-fit rounded-md bg-muted/60 p-1', className)} {...props} />
)
export const TabsTrigger = ({ className, ...props }: React.ComponentProps<typeof Primitive.Trigger>) => (
  <Primitive.Trigger
    className={cn(
      'rounded px-2 py-1 text-xs data-[state=active]:bg-card data-[state=active]:shadow-sm',
      className,
    )}
    {...props}
  />
)
export const TabsContent = ({ className, ...props }: React.ComponentProps<typeof Primitive.Content>) => (
  <Primitive.Content className={cn('my-3', className)} {...props} />
)

import * as Primitive from '@radix-ui/react-tabs'
import { cn } from '../../lib/utils'
export const Tabs = Primitive.Root
export const TabsList = ({ className, ...props }: React.ComponentProps<typeof Primitive.List>) => (
  <Primitive.List className={cn('flex w-fit max-w-full gap-0.5 overflow-x-auto rounded-lg bg-muted p-0.5', className)} {...props} />
)
export const TabsTrigger = ({ className, ...props }: React.ComponentProps<typeof Primitive.Trigger>) => (
  <Primitive.Trigger
    className={cn(
      'shrink-0 rounded-md px-2.5 py-1 text-[13px] text-muted-foreground hover:text-foreground focus-visible:-outline-offset-2 data-[state=active]:bg-card data-[state=active]:text-foreground data-[state=active]:shadow-xs',
      className,
    )}
    {...props}
  />
)
export const TabsContent = ({ className, ...props }: React.ComponentProps<typeof Primitive.Content>) => (
  <Primitive.Content className={cn('my-3', className)} {...props} />
)

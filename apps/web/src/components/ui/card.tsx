import { cn } from '../../lib/utils'
export const Card = ({ className, ...props }: React.ComponentProps<'section'>) => (
  <section
    className={cn('rounded-lg border border-border/60 bg-card p-4.5 text-card-foreground', className)}
    {...props}
  />
)
export const CardHeader = ({ className, ...props }: React.ComponentProps<'header'>) => (
  <header className={cn('grid gap-1', className)} {...props} />
)
export const CardTitle = ({ className, ...props }: React.ComponentProps<'h3'>) => (
  <h3 className={cn('mb-3 font-semibold', className)} {...props} />
)
export const CardDescription = ({ className, ...props }: React.ComponentProps<'p'>) => (
  <p className={cn('text-muted-foreground', className)} {...props} />
)
export const CardContent = ({ className, ...props }: React.ComponentProps<'div'>) => (
  <div className={cn('grid gap-3', className)} {...props} />
)
export const CardFooter = ({ className, ...props }: React.ComponentProps<'footer'>) => (
  <footer className={cn('flex items-center gap-2', className)} {...props} />
)

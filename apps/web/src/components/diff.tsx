import { useState } from 'react'
import { Copy, FileDiff } from 'lucide-react'
import { diffLines } from '../lib/format'
import { Button } from './ui/button'

const colors: Record<string, string> = {
  add: 'bg-done/10 text-emerald-950 dark:bg-done/15 dark:text-emerald-100',
  del: 'bg-destructive/10 text-red-950 dark:bg-destructive/15 dark:text-red-100',
  hunk: 'bg-running/10 text-running',
  file: 'bg-muted font-semibold',
  context: 'bg-background text-foreground',
}
const gutter = 'w-11 select-none shrink-0 border-r bg-foreground/3 px-1.5 text-right text-muted-foreground'
export function Diff({ content }: { content: string }) {
  const lines = diffLines(content)
  const [message, setMessage] = useState('')
  return (
    <section aria-label="Unified Diff" className="overflow-hidden rounded-md border border-border">
      <header className="row border-b bg-card px-2 py-1 font-mono tabular-nums">
        <FileDiff className="text-muted-foreground" />
        <code className="font-semibold text-done">+{lines.filter((l) => l.kind === 'add').length}</code>
        <code className="font-semibold text-destructive">−{lines.filter((l) => l.kind === 'del').length}</code>
        <small role="status">{message}</small>
        <Button
          className="ml-auto"
          size="sm"
          variant="ghost"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(content)
              setMessage('已复制')
            } catch {
              setMessage('复制失败')
            }
          }}
        >
          <Copy />复制 Diff
        </Button>
      </header>
      <div className="overflow-x-auto">
        <div className="min-w-max">
          {lines.map((l, i) => (
            <div className={'flex whitespace-pre font-mono text-xs leading-5 ' + colors[l.kind]} key={i}>
              <span aria-hidden className={gutter}>
                {l.before}
              </span>
              <span aria-hidden className={gutter}>
                {l.after}
              </span>
              <code className="px-2 leading-5">{l.text}</code>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

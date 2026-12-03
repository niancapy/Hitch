import { useState } from 'react'
import { diffLines } from '../lib/format'
import { Button } from './ui/button'

const colors: Record<string, string> = {
  add: 'bg-emerald-50 text-emerald-900 dark:bg-emerald-950/35 dark:text-emerald-200',
  del: 'bg-red-50 text-red-900 dark:bg-red-950/35 dark:text-red-200',
  hunk: 'bg-sky-50 text-sky-800 dark:bg-sky-950/35 dark:text-sky-300',
  file: 'bg-muted font-semibold',
}
const gutter = 'w-9 select-none shrink-0 bg-muted/70 px-1 text-right text-muted-foreground'
export function Diff({ content }: { content: string }) {
  const lines = diffLines(content)
  const [message, setMessage] = useState('')
  return (
    <section aria-label="Unified Diff" className="overflow-hidden rounded-md border border-border/60">
      <header className="flex items-center gap-2 border-b border-border/60 px-2">
        <code>+{lines.filter((l) => l.kind === 'add').length}</code>
        <code>−{lines.filter((l) => l.kind === 'del').length}</code>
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
          复制 Diff
        </Button>
      </header>
      <div className="overflow-x-auto">
        <div className="min-w-max">
          {lines.map((l, i) => (
            <div className={'flex whitespace-pre font-mono text-xs ' + (colors[l.kind] ?? '')} key={i}>
              <span aria-hidden className={gutter}>
                {l.before}
              </span>
              <span aria-hidden className={gutter}>
                {l.after}
              </span>
              <code className="px-2">{l.text}</code>
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}

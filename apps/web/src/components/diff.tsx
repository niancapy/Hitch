import { diffLines } from '../lib/format'
export function Diff({ content }: { content: string }) {
  return (
    <div className="diff" aria-label="Unified Diff">
      {diffLines(content).map((line, i) => (
        <div key={i} className={line.kind}>
          <i>{line.before}</i>
          <i>{line.after}</i>
          <code>{line.text}</code>
        </div>
      ))}
    </div>
  )
}

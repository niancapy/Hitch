import { stripVTControlCharacters } from 'node:util'

export type Span = { text: string; color?: string; bold?: boolean; italic?: boolean; underline?: boolean; dimColor?: boolean; strikethrough?: boolean }
export type ChatLine = { who: '你' | 'Hitch' | '错误'; text: string }
export const graphemes = new Intl.Segmenter()

// ASCII and common CJK text have no multi-code-point graphemes.
function characters(text: string) {
  if (/^[\x20-\x7e\n•│─\u3000-\u3029\u4e00-\u9fff\uff01-\uff60]*$/.test(text)) return text
  return Array.from(graphemes.segment(text), part => part.segment)
}

// Ink clips at terminal cells. Keep CJK characters and emoji clusters together when paging.
function cells(value: string) {
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3ffff}\p{Emoji_Presentation}\ufe0f]/u.test(value) ? 2 : 1
}

export function wrap(spans: Span[], width: number) {
  const rows: Span[][] = [[]]
  let column = 0
  for (const span of spans) {
    let text = ''
    for (const segment of characters(span.text)) {
      const size = cells(segment)
      if (segment === '\n' || column + size > width) {
        if (text) rows.at(-1)!.push({ ...span, text })
        rows.push([])
        column = 0
        text = ''
        if (segment === '\n') continue
      }
      column += size
      text += segment
    }
    if (text) rows.at(-1)!.push({ ...span, text })
  }
  return rows
}

function inline(text: string): Span[] {
  const spans: Span[] = []
  const tokens = /`([^`]+)`|\*\*(.+?)\*\*|(?<!\w)__(.+?)__(?!\w)|\*([^*]+)\*|(?<!\w)_([^_]+)_(?!\w)|~~(.+?)~~|\[([^\]]+)\]\(([^)]+)\)/g
  let start = 0
  for (const match of text.matchAll(tokens)) {
    if (match.index > start) spans.push({ text: text.slice(start, match.index) })
    const [, code, strong, bold, emphasis, italic, deleted, title, url] = match
    if (code) spans.push({ text: code, color: 'cyan' })
    else if (strong || bold) {
      for (const span of inline((strong || bold)!)) spans.push({ ...span, bold: true })
    }
    else if (emphasis || italic) spans.push({ text: (emphasis || italic)!, italic: true })
    else if (deleted) spans.push({ text: deleted, strikethrough: true })
    else spans.push({ text: title!, underline: true }, { text: ' (' + url + ')', dimColor: true })
    start = match.index + match[0].length
  }
  if (start < text.length) spans.push({ text: text.slice(start) })
  return spans
}

function table(rows: string[], width: number) {
  const data = rows.map(row => row.trim().replace(/^\||\|$/g, '').split('|').map(cell => inline(cell.trim())))
  const widths = data[0]!.map(() => 0)
  const sizes = data.map(row => row.map((cell, col) => {
    let size = 0
    for (const span of cell) {
      for (const segment of characters(span.text)) size += cells(segment)
    }
    widths[col] = Math.max(widths[col] ?? 0, size)
    return size
  }))
  const fits = widths.reduce((a, b) => a + b + 3, -3) <= width
  return data.map((row, i) => row.flatMap((cell, col) => {
    const spans: Span[] = i ? cell : cell.map(span => ({ ...span, bold: true }))
    if (col < row.length - 1) spans.push({ text: ' '.repeat(fits ? widths[col]! - sizes[i]![col]! : 0) + ' │ ', dimColor: true })
    return spans
  }))
}

export function messageRows(line: ChatLine, width: number, streaming = false) {
  const source = stripVTControlCharacters(line.text).replace(/\r\n?/g, '\n').replace(/\t/g, '    ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '')
  if (line.who !== 'Hitch') return wrap([{ text: source }], width)
  const lines = source.split('\n')
  const output: Span[][] = []
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!
    const marker = /^\s*(`{3,}|~{3,})(.*)/.exec(text)
    if (fence) {
      if (marker?.[1]?.startsWith(fence) && !marker[2]!.trim()) {
        fence = ''
        output.push([{ text: '╰──', dimColor: true }])
        continue
      }
      const color = text.startsWith('+') ? 'green' : text.startsWith('-') ? 'red' : undefined
      output.push([{ text: '│ ', dimColor: true }, { text, color }])
    } else if (marker) {
      fence = marker[1]!
      output.push([{ text: '╭─ ' + (marker[2]!.trim() || '代码'), dimColor: true }])
    } else if (/^\s*#{1,6}\s+/.test(text)) {
      output.push(inline(text.replace(/^\s*#{1,6}\s+/, '')).map(span => ({ ...span, color: 'cyan', bold: true })))
    } else if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(text)) {
      output.push([{ text: '─'.repeat(Math.min(width, 36)), dimColor: true }])
    } else if (text.includes('|') && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)+\|?\s*$/.test(lines[i + 1] ?? '')) {
      const rows = [text]
      i++
      while (lines[i + 1]?.includes('|')) rows.push(lines[++i]!)
      output.push(...table(rows, width))
    } else {
      let body = text.replace(/^(\s*)[-+*]\s+/, '$1• ').replace(/^\s*>\s?/, '▏ ')
      if (streaming && i === lines.length - 1) {
        // Close an unfinished inline span for this frame only.
        if ((body.match(/`/g)?.length ?? 0) % 2) body += '`'
        if ((body.match(/\*\*/g)?.length ?? 0) % 2) body += '**'
      }
      output.push(inline(body))
    }
  }
  return output.flatMap(row => wrap(row, width))
}

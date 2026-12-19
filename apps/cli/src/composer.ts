import { useMemo, useRef, useState } from 'react'
import type { Key } from 'ink'
import { graphemes, wrap } from './markdown.js'

const commands = [
  ['/new', '新建会话  [--role 角色] [目录]'],
  ['/sessions', '列出会话'],
  ['/use', '恢复会话  <id>'],
  ['/agent', '查看或切换引擎'],
  ['/steer', '插队纠偏  <消息>'],
  ['/promote', '升格为任务  [playbook]'],
  ['/clear', '清空当前屏幕'],
  ['/help', '快捷键帮助'],
  ['/quit', '退出 Hitch'],
] as const

export function masked(text: string) {
  return text.replace(/(--api-key(?:=|\s+))\S+/g, '$1***')
}

export function useComposer(width: number) {
  const [draft, set] = useState({ text: '', pos: 0 })
  const { text, pos } = draft
  const [choice, select] = useState(0)
  const history = useRef<string[]>([])
  const index = useRef(0)
  const saved = useRef(draft)
  const matches = /^\/\w*$/.test(text) ? commands.filter(([name]) => name.startsWith(text)) : []
  const menu = matches[0]?.[0] === text ? [] : matches
  const selected = menu[choice]?.[0]
  function replace(value: string) {
    set({ text: value, pos: value.length })
    select(0)
  }
  function submit() {
    const value = text.trim()
    if (value && !value.startsWith('/agent') && !value.includes('--api-key') && history.current.at(-1) !== value) {
      history.current = [...history.current.slice(-99), value]
    }
    index.current = history.current.length
    replace('')
  }
  function edit(input: string, key: Key) {
    if (selected && (key.tab || key.return)) return replace(selected + (['/use', '/steer'].includes(selected) ? ' ' : ''))
    if (key.upArrow || key.downArrow) {
      const step = key.upArrow ? -1 : 1
      if (menu.length) return select((choice + step + menu.length) % menu.length)
      const end = history.current.length
      if (index.current === end) saved.current = draft
      index.current = Math.max(0, Math.min(end, index.current + step))
      if (index.current === end) set(saved.current)
      else replace(history.current[index.current]!)
      return
    }
    select(0)
    const insert = key.return || (key.ctrl && input === 'j') ? '\n' : input.replace(/\r\n?/g, '\n').replace(/\t/g, '    ')
    set(({ text, pos }) => {
      const left = text.slice(0, pos), right = text.slice(pos)
      if (key.home || (key.ctrl && input === 'a')) return { text, pos: 0 }
      if (key.end || (key.ctrl && input === 'e')) return { text, pos: text.length }
      if (key.ctrl && input === 'u') return { text: right, pos: 0 }
      if (key.ctrl && input === 'k') return { text: left, pos }
      // Ink maps both DEL backspace and Delete to key.delete. Ctrl+D deletes forward.
      if (key.leftArrow || key.backspace || key.delete) {
        const prev = graphemes.segment(text).containing(pos - 1)?.index ?? 0
        return { text: key.leftArrow ? text : text.slice(0, prev) + right, pos: prev }
      }
      if (key.rightArrow || (key.ctrl && input === 'd')) {
        const next = pos + (graphemes.segment(text).containing(pos)?.segment.length ?? 0)
        return key.rightArrow ? { text, pos: next } : { text: left + text.slice(next), pos }
      }
      if (insert !== '\n' && (key.ctrl || key.meta || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(insert))) return { text, pos }
      return { text: left + insert + right, pos: pos + insert.length }
    })
  }
  const layout = useMemo(() => {
    const display = masked(text)
    const caret = masked(text.slice(0, pos)).length
    const rows = wrap([{ text: display.slice(0, caret) }, { text: '█', color: 'cyan' }, { text: display.slice(caret) }], width)
    return { rows, cursor: rows.findIndex(row => row.some(span => span.color)) }
  }, [text, pos, width])
  return { text, menu, choice, edit, submit, ...layout, clear: () => replace('') }
}

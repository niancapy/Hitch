import { useEffect, useState } from 'react'

type Drafts = Record<string, string>
type Snapshot = { selected: string; cwd: string; drafts: Drafts }
const storageWarning = '草稿暂时只能保留在当前页面，刷新后可能丢失。'
const unsaved = new Map<string, Snapshot>()

function load(key: string): Snapshot & { warning?: string } {
  const pending = unsaved.get(key)
  if (pending) return pending
  const empty = { selected: '', cwd: '', drafts: {} }
  let value: unknown
  try {
    const raw = sessionStorage.getItem(key)
    if (!raw) return empty
    value = JSON.parse(raw)
  } catch (cause) {
    return cause instanceof SyntaxError ? empty : { ...empty, warning: storageWarning }
  }
  if (!value || typeof value !== 'object' || !('version' in value) || value.version !== 1) return empty
  const drafts: Drafts = {}
  if ('drafts' in value && value.drafts && typeof value.drafts === 'object' && !Array.isArray(value.drafts)) {
    for (const [name, text] of Object.entries(value.drafts)) {
      if (typeof text === 'string' && text && /^(session:|new:)/.test(name)) drafts[name] = text
    }
  }
  const selected = 'selected' in value && typeof value.selected === 'string' ? value.selected : ''
  return {
    selected: /^[\w-]+$/.test(selected) ? selected : '',
    cwd: 'cwd' in value && typeof value.cwd === 'string' ? value.cwd : '',
    drafts,
  }
}

function save(key: string, snapshot: Snapshot) {
  const { selected, cwd, drafts } = snapshot
  const entries = Object.entries(drafts).filter(([, text]) => text)
  try {
    if (selected || cwd || entries.length) {
      sessionStorage.setItem(key, JSON.stringify({ version: 1, selected, cwd, drafts: Object.fromEntries(entries) }))
    } else sessionStorage.removeItem(key)
    unsaved.delete(key)
    return ''
  } catch {
    unsaved.set(key, snapshot)
    return storageWarning
  }
}

// A prompt can fail after switching away from its daemon and back.
const active = new Map<string, (update: (previous: Drafts) => Drafts) => void>()

export function useDrafts(key: string) {
  const [initial] = useState(() => load(key))
  const [selected, select] = useState(initial.selected)
  const [cwd, setCwd] = useState(initial.cwd)
  const [drafts, draft] = useState(initial.drafts)
  const [warning, warn] = useState(initial.warning)

  useEffect(() => {
    active.set(key, draft)
    return () => { active.delete(key) }
  }, [key])
  useEffect(() => {
    if (initial.warning && drafts === initial.drafts && selected === initial.selected && cwd === initial.cwd) return
    warn(save(key, { selected, cwd, drafts }))
  }, [key, selected, cwd, drafts, initial])

  function restore(name: string, text: string) {
    const prepend = (previous: Drafts) => ({ ...previous, [name]: [text, previous[name]].filter(Boolean).join('\n') })
    const update = active.get(key)
    if (update) return update(prepend)
    const saved = load(key)
    const recovered = { selected: saved.selected, cwd: saved.cwd, drafts: prepend(saved.drafts) }
    if (saved.warning) unsaved.set(key, recovered)
    else save(key, recovered)
  }

  return { selected, select, cwd, setCwd, drafts, draft, restore, warning }
}

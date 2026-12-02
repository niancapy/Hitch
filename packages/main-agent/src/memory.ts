import { randomUUID } from 'node:crypto'
import { closeSync, constants as F, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'

class UnsafePath extends Error {}
function validate(path: string) {
  if (/[\\:\p{Cc}]/u.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new UnsafePath('Invalid memory path: ' + JSON.stringify(path))
  }
}
function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

export class MemoryStore {
  private root: string
  constructor(vaultDir: string) { this.root = resolve(vaultDir, 'memory') }

  // Resolve internal links, then bind each canonical directory with O_NOFOLLOW.
  // Creation, rename and cleanup share the same parent handle.
  private access<T>(path: string, create: boolean, use: (target: string, parent: string) => T): T {
    if (path) validate(path)
    let current = this.root
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) throw new UnsafePath('Linked memory root')
    for (const part of path ? path.split('/') : []) {
      current = join(current, part)
      if (!lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) continue
      try { current = realpathSync(current) } catch (error) {
        if (missing(error) || (error as NodeJS.ErrnoException).code === 'ELOOP') throw new UnsafePath('Invalid memory link: ' + path)
        throw error
      }
      if (current !== this.root && !current.startsWith(this.root + sep)) throw new UnsafePath('Outside memory: ' + path)
    }
    const parts = relative(this.root, current).split(sep)
    const leaf = parts.pop()!
    if (create) mkdirSync(this.root, { recursive: true })
    const flags = F.O_DIRECTORY | F.O_NOFOLLOW
    let fd = openSync(this.root, flags)
    try {
      for (const part of parts) {
        const child = join('/proc/self/fd', String(fd), part)
        if (create) mkdirSync(child, { recursive: true })
        const next = openSync(child, flags)
        closeSync(fd)
        fd = next
      }
      const parent = '/proc/self/fd/' + fd
      return use(join(parent, leaf), parent)
    } finally { closeSync(fd) }
  }

  read(path: string) {
    validate(path)
    return this.access(path, false, target => {
      const fd = openSync(target, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK)
      try {
        if (!fstatSync(fd).isFile()) throw new Error('Expected memory file: ' + path)
        return readFileSync(fd, 'utf8')
      } finally { closeSync(fd) }
    })
  }
  write(path: string, content: string) {
    validate(path)
    return this.access(path, true, (target, parent) => {
      const temp = join(parent, randomUUID() + '.tmp')
      const fd = openSync(temp, 'wx', 0o600)
      try {
        try { writeFileSync(fd, content) } finally { closeSync(fd) }
        renameSync(temp, target)
      } catch (error) { unlinkSync(temp); throw error }
      return { path, bytes: Buffer.byteLength(content) }
    })
  }
  append(path: string, entry: string) {
    validate(path)
    return this.access(path, true, target => {
      const fd = openSync(target, F.O_APPEND | F.O_CREAT | F.O_WRONLY | F.O_NOFOLLOW | F.O_NONBLOCK, 0o600)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected private memory file: ' + path)
        const bytes = writeSync(fd, entry)
        if (bytes !== Buffer.byteLength(entry)) throw new Error('Incomplete memory append')
        return { path, bytes }
      } finally { closeSync(fd) }
    })
  }
  list(prefix?: string) {
    if (prefix !== undefined) validate(prefix)
    const files: string[] = []
    const visit = (path: string, ancestors: Set<string>) => this.access(path, false, target => {
      const stat = path ? lstatSync(target) : undefined
      if (stat?.isFile()) { if (path.startsWith(prefix ?? '')) files.push(path); return }
      if (stat && !stat.isDirectory()) return
      const fd = openSync(path ? target : target + '/.', F.O_DIRECTORY | F.O_NOFOLLOW)
      try {
        const dir = '/proc/self/fd/' + fd
        const canonical = realpathSync(dir)
        if (ancestors.has(canonical)) return
        const parents = new Set(ancestors).add(canonical)
        for (const name of readdirSync(dir)) {
          try { visit(path ? path + '/' + name : name, parents) } catch (error) {
            if (!(error instanceof UnsafePath) && !missing(error)) throw error
          }
        }
      } finally { closeSync(fd) }
    })
    try { visit('', new Set()) } catch (error) { if (!missing(error)) throw error }
    return files.sort()
  }
  search(query: string, { limit = 10, maxSnippetChars = 240 } = {}) {
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))]
    const hits: { path: string; score: number; line: number; snippet: string }[] = []
    for (const path of this.list()) {
      this.read(path).split(/\r?\n/).forEach((text, i) => {
        const lower = text.toLowerCase()
        const score = words.filter(word => lower.includes(word)).length
        if (score) hits.push({ path, score, line: i + 1, snippet: text.slice(0, maxSnippetChars) })
      })
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit)
  }
  loadContext(files = ['profile.md']) {
    return files.flatMap(path => {
      try { return ['## ' + path + '\n\n' + this.read(path)] }
      catch (error) { if (missing(error)) return []; throw error }
    }).join('\n\n')
  }
}

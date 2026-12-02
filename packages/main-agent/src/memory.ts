import { randomUUID } from 'node:crypto'
import { closeSync, constants as F, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, readSync, writeFileSync, writeSync } from 'node:fs'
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

// Control characters are excluded from user paths and from list/search results.
const pause = new Int32Array(new SharedArrayBuffer(4))
// Fields 1, 3 and 22 of Linux proc stat identify a live thread incarnation.
function ownerIdentity(tid: string) {
  const stat = readFileSync('/proc/' + tid + '/stat', 'utf8')
  const [state, ...fields] = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
  if (state === 'Z' || state === 'X') return undefined
  return stat.slice(0, stat.indexOf(' ')) + '-' + fields[18]
}

function readTicket(parent: string, name: string, boot: string) {
  const match = /^\x01claim-([\da-f-]{36})-(\d+)-(\d+)-([\da-f-]{36})$/.exec(name)
  if (!match) return undefined
  const [, bootId, tid, start] = match
  const path = join(parent, name)
  let owner: string | undefined
  if (boot === bootId) {
    try { owner = ownerIdentity(tid!) }
    catch (error) { if (!missing(error)) throw error }
  }
  if (owner !== tid + '-' + start) {
    // Each name belongs to a single acquisition, even after PID reuse.
    rmSync(path + '.tmp', { force: true })
    rmSync(path, { force: true })
    return undefined
  }
  let input: number
  try { input = openSync(path, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK) }
  catch (error) { if (missing(error)) return undefined; throw error }
  try {
    if (!fstatSync(input).isFile()) throw new UnsafePath('Invalid memory claim')
    const buf = Buffer.alloc(8)
    return readSync(input, buf) === 8 ? buf.readDoubleBE() : 0
  } finally { closeSync(input) }
}

function publish(target: string, parent: string, fill: (fd: number) => void) {
  const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  const claim = '\x01claim-' + boot + '-' + ownerIdentity('thread-self') + '-' + randomUUID()
  const path = join(parent, claim)
  const temp = path + '.tmp'
  const deadline = performance.now() + 5000
  const contenders = () => readdirSync(parent).filter(name => name.startsWith('\x01claim-') && name !== claim && !name.endsWith('.tmp'))
  // Lamport bakery lock. Publish intent before reading tickets. An empty
  // claim means its owner is choosing; equal tickets sort by claim name.
  const ticket = openSync(path, 'wx', 0o600)
  try {
    let rank = 1
    for (const name of contenders()) rank = Math.max(rank, (readTicket(parent, name, boot) ?? 0) + 1)
    const buf = Buffer.alloc(8)
    buf.writeDoubleBE(rank)
    if (writeSync(ticket, buf) !== buf.length) throw new Error('Incomplete memory ticket')
    while (contenders().some(name => {
      const other = readTicket(parent, name, boot)
      return other !== undefined && (other < rank || (other === rank && name < claim))
    })) {
      if (performance.now() >= deadline) throw new Error('Timed out waiting for memory write lock')
      Atomics.wait(pause, 0, 0, 5)
    }
    const fd = openSync(temp, 'wx', 0o600)
    try { fill(fd) } finally { closeSync(fd) }
    renameSync(temp, target)
  } finally {
    closeSync(ticket)
    rmSync(temp, { force: true })
    rmSync(path, { force: true })
  }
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
      publish(target, parent, fd => writeFileSync(fd, content))
      return { path, bytes: Buffer.byteLength(content) }
    })
  }
  append(path: string, entry: string) {
    validate(path)
    return this.access(path, true, (target, parent) => {
      const bytes = Buffer.byteLength(entry)
      publish(target, parent, output => {
        let input: number | undefined
        try { input = openSync(target, F.O_RDONLY | F.O_NOFOLLOW | F.O_NONBLOCK) }
        catch (error) { if (!missing(error)) throw error }
        if (input !== undefined) {
          try {
            const stat = fstatSync(input)
            if (!stat.isFile() || stat.nlink !== 1) throw new Error('Expected private memory file: ' + path)
            writeFileSync(output, readFileSync(input))
          } finally { closeSync(input) }
        }
        if (writeSync(output, entry) !== bytes) throw new Error('Incomplete memory append')
      })
      return { path, bytes }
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

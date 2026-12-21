import { ArtifactKindSchema, ArtifactSchema, generateId, type ArtifactKind } from '@hitch/shared'
import type Database from 'better-sqlite3'
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { byId, insert } from './rows.js'

const input = ArtifactSchema.omit({ id: true, version: true, created_at: true }).partial({ run_id: true, metadata_json: true })
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY
const CHILD_DIR_FLAGS = DIR_FLAGS | constants.O_NOFOLLOW
const CREATE_FILE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function fdPath(dirFd: number, name: string): string {
  return `/proc/self/fd/${dirFd}/${name}`
}

function openMirrorDir(worktreePath: string): number {
  let dirFd = openSync(worktreePath, DIR_FLAGS)
  for (const part of ['.hitch', 'artifacts']) {
    let nextFd: number
    try {
      const child = fdPath(dirFd, part)
      try {
        mkdirSync(child)
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error
      }
      try {
        nextFd = openSync(child, CHILD_DIR_FLAGS)
      } catch (error) {
        if (hasCode(error, 'ELOOP') || hasCode(error, 'ENOTDIR')) {
          throw new Error('Artifact mirror directory must stay inside the worktree', { cause: error })
        }
        throw error
      }
    } catch (error) {
      closeSync(dirFd)
      throw error
    }
    closeSync(dirFd)
    dirFd = nextFd
  }
  return dirFd
}

// node:fs has no directory-relative *at calls. Recheck before each pathname
// operation on non-Linux platforms; a concurrent parent swap can still race it.
function portableMirror(worktree: string) {
  const root = resolve(worktree)
  const realRoot = realpathSync.native(root)
  const unsafe = 'Artifact mirror directory must stay inside the worktree'
  function insideRoot(path: string) {
    const fromRoot = relative(realRoot, realpathSync.native(path))
    return fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot)
  }
  function checkDirectory(path: string) {
    if (!lstatSync(path).isDirectory() || !insideRoot(path))
      throw new Error(unsafe)
  }
  let dir = root
  for (const part of ['.hitch', 'artifacts']) {
    checkDirectory(dir)
    dir = join(dir, part)
    try { mkdirSync(dir) } catch (error) { if (!hasCode(error, 'EEXIST')) throw error }
  }
  return (name: string) => {
    checkDirectory(dir)
    const file = join(dir, name)
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && (stat.isSymbolicLink() || !insideRoot(file))) throw new Error(unsafe)
    return file
  }
}

function writeNewFile(path: string, content: string, onCreated: () => void): void {
  const fd = openSync(path, CREATE_FILE_FLAGS, 0o666)
  try {
    onCreated()
    if (!fstatSync(fd).isFile()) throw new Error('Expected regular artifact file')
    writeFileSync(fd, content)
  } finally { closeSync(fd) }
}

function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }
}

export class ArtifactRepo {
  constructor(private db: Database.Database) {}
  write(data: z.input<typeof input>) {
    const fields = input.parse(data)
    const undo: (() => void)[] = []
    let backup: (() => string) | undefined
    let dirFd: number | undefined
    const publish = this.db.transaction(() => {
      const path = this.db.prepare('SELECT worktree_path FROM tasks WHERE id = ?').pluck().get(fields.task_id)
      if (typeof path !== 'string' || !path) throw new Error('Artifact requires a task with a worktree')
      if (path.includes('\0') || path.split(/[\\/]/).includes('..')) throw new Error('Unsafe artifact worktree path')
      let mirrorPath: (name: string) => string
      if (process.platform === 'linux') {
        const fd = openMirrorDir(path)
        dirFd = fd
        mirrorPath = name => fdPath(fd, name)
      } else {
        mirrorPath = portableMirror(path)
      }
      const previous = this.getLatestByKind(fields.task_id, fields.kind)
      const row = ArtifactSchema.parse({ run_id: null, metadata_json: null, ...fields,
        id: generateId(), version: (previous?.version ?? 0) + 1, created_at: Date.now() })
      insert(this.db, 'artifacts', row)
      const temporary = () => mirrorPath(row.id + '.tmp')
      const archive = () => mirrorPath(`${row.kind}-v${row.version}.md`)
      const latest = () => mirrorPath(row.kind + '.md')
      const saved = () => mirrorPath(row.id + '.bak')
      writeNewFile(temporary(), row.content_md, () => undo.push(() => unlinkIfPresent(temporary())))
      writeNewFile(archive(), row.content_md, () => undo.push(() => unlinkSync(archive())))
      try {
        linkSync(latest(), saved())
        backup = saved
        undo.push(() => unlinkIfPresent(saved()))
      } catch (error) {
        if (!hasCode(error, 'ENOENT')) throw error
      }
      renameSync(temporary(), latest())
      // Keep the old inode until the transaction wrapper has completed COMMIT.
      if (backup) {
        // Restore by rename instead of deleting the retained link.
        undo.pop()
        undo.push(() => renameSync(saved(), latest()))
      } else {
        undo.push(() => unlinkSync(latest()))
      }
      return row
    })
    try {
      let row
      try {
        row = publish.immediate()
      } catch (error) {
        const failures: unknown[] = []
        for (const action of undo.reverse()) {
          try { action() } catch (cleanupError) { failures.push(cleanupError) }
        }
        if (failures.length) {
          throw new AggregateError([error, ...failures], 'Artifact write and mirror rollback failed', { cause: error })
        }
        throw error
      }
      if (backup) unlinkSync(backup())
      return row
    } finally {
      if (dirFd !== undefined) closeSync(dirFd)
    }
  }
  getById(id: string) { return ArtifactSchema.optional().parse(byId(this.db, 'artifacts', id)) }
  listByTask(id: string) {
    return ArtifactSchema.array().parse(this.db.prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at, id').all(z.string().parse(id)))
  }
  getLatestByKind(id: string, kind: ArtifactKind) {
    return ArtifactSchema.optional().parse(this.db.prepare('SELECT * FROM artifacts WHERE task_id = ? AND kind = ? ORDER BY version DESC LIMIT 1')
      .get(z.string().parse(id), ArtifactKindSchema.parse(kind)))
  }
}

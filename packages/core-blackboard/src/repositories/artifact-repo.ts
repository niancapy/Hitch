import { ArtifactKindSchema, ArtifactSchema, generateId, type ArtifactKind } from '@hitch/shared'
import type Database from 'better-sqlite3'
import { closeSync, constants, copyFileSync, linkSync, mkdirSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { byId, insert } from './rows.js'

const input = ArtifactSchema.omit({ id: true, version: true, created_at: true }).partial({ run_id: true, metadata_json: true })

export class ArtifactRepo {
  constructor(private db: Database.Database) {}
  write(data: z.input<typeof input>) {
    const fields = input.parse(data)
    const undo: (() => void)[] = []
    let backup: string | undefined
    const publish = this.db.transaction(() => {
      const path = this.db.prepare('SELECT worktree_path FROM tasks WHERE id = ?').pluck().get(fields.task_id)
      if (typeof path !== 'string' || !path) throw new Error('Artifact requires a task with a worktree')
      let dir = realpathSync(path)
      for (const part of ['.hitch', 'artifacts']) {
        dir = join(dir, part)
        mkdirSync(dir, { recursive: true })
        if (realpathSync(dir) !== dir) throw new Error('Artifact mirror directory must stay inside the worktree')
      }
      const previous = this.getLatestByKind(fields.task_id, fields.kind)
      const row = ArtifactSchema.parse({ run_id: null, metadata_json: null, ...fields,
        id: generateId(), version: (previous?.version ?? 0) + 1, created_at: Date.now() })
      insert(this.db, 'artifacts', row)
      const temporary = join(dir, row.id + '.tmp')
      const archive = join(dir, `${row.kind}-v${row.version}.md`)
      const latest = join(dir, row.kind + '.md')
      const saved = join(dir, row.id + '.bak')
      const fd = openSync(temporary, 'wx')
      undo.push(() => rmSync(temporary, { force: true }))
      try { writeFileSync(fd, row.content_md) } finally { closeSync(fd) }
      copyFileSync(temporary, archive, constants.COPYFILE_EXCL)
      undo.push(() => rmSync(archive))
      try {
        linkSync(latest, saved)
        backup = saved
        undo.push(() => rmSync(saved, { force: true }))
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      }
      renameSync(temporary, latest)
      // Keep the old inode until the transaction wrapper has completed COMMIT.
      if (backup) {
        // Restore by rename instead of deleting the retained link.
        undo.pop()
        undo.push(() => renameSync(saved, latest))
      } else {
        undo.push(() => rmSync(latest))
      }
      return row
    })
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
    if (backup) rmSync(backup)
    return row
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

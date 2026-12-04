import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadVault } from '@hitch/core-assets'
import { createBlackboard } from '@hitch/core-blackboard'
import { afterEach, beforeEach } from 'vitest'
import { MemoryStore } from '../src/index.js'

export let root: string, board: ReturnType<typeof createBlackboard>, memory: MemoryStore, vault: ReturnType<typeof loadVault>
beforeEach(() => {
  root = mkdtempSync(join(realpathSync.native(tmpdir()), 'hitch-main-agent-'))
  board = createBlackboard(join(root, 'board.sqlite'))
  memory = new MemoryStore(root)
  vault = loadVault(fileURLToPath(new URL('../../../vault/', import.meta.url)))
})
afterEach(() => { board.close(); rmSync(root, { recursive: true, force: true }) })

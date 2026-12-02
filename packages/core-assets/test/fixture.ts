import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach } from 'vitest'

export const vaultDir = fileURLToPath(new URL('../../../vault/', import.meta.url))
const roots: string[] = []
export function tempDir() {
  const root = mkdtempSync(join(tmpdir(), 'hitch-assets-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

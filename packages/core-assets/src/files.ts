import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

export function checkRelative(path: string) {
  if (/[\\:\0]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error('Invalid relative path: ' + path)
  }
  return path
}

export function vaultPath(root: string, path: string) {
  const target = realpathSync(join(root, checkRelative(path)))
  const suffix = relative(root, target)
  if (suffix === '..' || suffix.startsWith('..' + sep)) throw new Error(path + ': outside vault')
  return target
}

export function atomicWrite(path: string, content: string) {
  const temp = join(dirname(path), randomUUID() + '.tmp')
  try {
    writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

export function materializeWorkspaceFiles(worktreeDir: string, files: { relativePath: string; content: string }[]) {
  const root = realpathSync(worktreeDir)
  for (const { relativePath, content } of files) {
    const parts = checkRelative(relativePath).split('/')
    const filename = parts.pop()!
    let parent = root
    for (const part of parts) {
      parent = join(parent, part)
      const existing = lstatSync(parent, { throwIfNoEntry: false })
      if (!existing) mkdirSync(parent)
      else if (!existing.isDirectory()) throw new Error(relativePath + ': expected directory')
    }
    const path = join(parent, filename)
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(relativePath + ': symlink target')
    atomicWrite(path, content)
  }
}

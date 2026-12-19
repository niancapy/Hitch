import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import { PtyFallbackDriver } from './pty-fallback-driver.js'

const runner = new PtyFallbackDriver()
async function git(cwd: string, args: string[], signal?: AbortSignal, append?: (chunk: string) => void, expected = 0) {
  const result = await runner.run({ command: 'git', cwd, args, signal, timeoutMs: 30000,
    onOutput: ({ stream, chunk }) => { if (stream === 'stdout') append?.(chunk) },
    maxOutputChars: append ? 4096 : 16 * 1024 * 1024 })
  if (result.exitCode !== expected || result.timedOut) throw new Error('git ' + args[0] + ' failed: ' + result.stderr)
  if (!append && result.truncated) throw new Error('Git metadata exceeds output limit')
  return result.stdout
}

async function baseCommit(cwd: string, ref: string, signal?: AbortSignal) {
  if (!ref || /^-|[\s\x00-\x1f\x7f]/u.test(ref)) throw new Error('Invalid baseBranch')
  await git(cwd, ['check-ref-format', 'refs/heads/' + ref], signal)
  return (await git(cwd, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + ref + '^{commit}'], signal)).trim()
}

async function location(repoRoot: string, taskId: string, worktreesRoot?: string, create = false) {
  if (typeof taskId !== 'string' || !taskId || /[^a-zA-Z0-9_-]/.test(taskId)) throw new Error('Invalid taskId')
  if (!isAbsolute(repoRoot) || (worktreesRoot !== undefined && !isAbsolute(worktreesRoot))) {
    throw new Error('Worktree roots must be absolute')
  }
  const root = resolve(worktreesRoot ?? join(await realpath(repoRoot), '.runtime/worktrees'))
  // Inspect existing ancestors before creating anything below them.
  for (let path = root; path !== resolve(path, '..'); path = resolve(path, '..')) {
    const stat = await lstat(path).catch(error => { if (error.code !== 'ENOENT') throw error })
    if (stat?.isSymbolicLink()) throw new Error('Symlink in worktreesRoot: ' + path)
  }
  const worktreePath = join(root, taskId)
  if ((await lstat(worktreePath).catch(error => { if (error.code !== 'ENOENT') throw error }))?.isSymbolicLink()) {
    throw new Error('Symlink at worktreePath')
  }
  if (create) await mkdir(root, { recursive: true })
  return { taskId, branch: 'hitch-dev/' + taskId, worktreePath }
}

async function checkoutInfo(cwd: string, signal?: AbortSignal) {
  const output = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel',
    '--git-common-dir', '--git-dir', '--symbolic-full-name', 'HEAD'], signal)
  const [root, commonDir, gitDir, branch, ...extra] = output.replace(/\r?\n$/, '').split(/\r?\n/)
  if (!root || normalize(root) !== cwd || !commonDir || !gitDir || !branch || extra.length)
    throw new Error('Invalid Git checkout at ' + cwd)
  return { commonDir: normalize(commonDir), gitDir: normalize(gitDir), branch }
}

export class WorktreeManager {
  async repositoryRoot(cwd: string) {
    return realpath((await git(cwd, ['rev-parse', '--show-toplevel'])).replace(/\r?\n$/, ''))
  }

  async createWorktree({ repoRoot, taskId, baseBranch = 'main', worktreesRoot, signal }: {
    repoRoot: string, taskId: string, baseBranch?: string, worktreesRoot?: string, signal?: AbortSignal
  }) {
    const commit = await baseCommit(repoRoot, baseBranch, signal)
    const target = await location(repoRoot, taskId, worktreesRoot, true)
    await git(repoRoot, ['worktree', 'add', '-b', target.branch, '--', target.worktreePath, commit], signal)
    return { ...target, baseCommit: commit }
  }

  async assertTaskWorktree(repoRoot: string, taskId: string, worktreePath: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const target = await location(repoRoot, taskId)
    if (target.worktreePath !== join(repoRoot, '.runtime/worktrees', taskId) ||
        normalize(worktreePath) !== target.worktreePath || await realpath(worktreePath) !== target.worktreePath)
      throw new Error('Task worktree path does not match the project')

    const marker = join(target.worktreePath, '.git')
    if ((await lstat(join(repoRoot, '.git'))).isSymbolicLink() || !(await lstat(marker)).isFile())
      throw new Error('Invalid task worktree .git link')
    const ref = 'refs/heads/' + target.branch
    const entries = await this.listWorktrees(repoRoot, signal)
    const registered = entries.find(tree => tree.path === target.worktreePath)
    if (!registered || registered.unavailable || registered.branch !== ref)
      throw new Error('Task worktree is not registered on the expected branch')

    const project = await checkoutInfo(resolve(repoRoot), signal)
    const tree = await checkoutInfo(target.worktreePath, signal)
    if (tree.branch !== ref || tree.commonDir !== project.commonDir ||
        dirname(tree.gitDir) !== join(project.commonDir, 'worktrees') || await realpath(tree.gitDir) !== tree.gitDir)
      throw new Error('Task worktree Git metadata does not match the project')
    // A copied .git file can point to another checkout of the same branch.
    const backlink = await readFile(join(tree.gitDir, 'gitdir'), { encoding: 'utf8', signal })
    if (resolve(tree.gitDir, backlink.replace(/\r?\n$/, '')) !== marker)
      throw new Error('Task worktree registration points to another checkout')
    signal?.throwIfAborted()
  }

  async listWorktrees(repoRoot: string, signal?: AbortSignal) {
    const output = await git(repoRoot, ['worktree', 'list', '--porcelain', '-z'], signal)
    return output.split('\0\0').filter(Boolean).map(record => {
      const fields = record.split('\0')
      return { path: normalize(fields[0]!.slice('worktree '.length)), head: fields.find(f => f.startsWith('HEAD '))?.slice(5),
        branch: fields.find(f => f.startsWith('branch '))?.slice(7), bare: fields.includes('bare'), detached: fields.includes('detached'),
        ...(fields.some(field => /^(locked|prunable)( |$)/.test(field)) && { unavailable: true }) }
    })
  }
  async pruneStaleWorktrees({ repoRoot, retainTaskIds, checkCleanOnly = true, eligible, onRemoved }: {
    repoRoot: string; retainTaskIds: ReadonlySet<string>; checkCleanOnly?: boolean
    eligible?(id: string): boolean; onRemoved?(id: string, path: string): void
  }) {
    const root = join(await realpath(repoRoot), '.runtime/worktrees')
    const removed: string[] = []
    for (const tree of await this.listWorktrees(repoRoot)) {
      const id = basename(tree.path)
      if (tree.unavailable || !/^[a-zA-Z0-9_-]+$/.test(id) || tree.path !== join(root, id) ||
          tree.branch !== 'refs/heads/hitch-dev/' + id || retainTaskIds.has(id) || (eligible && !eligible(id))) continue
      await location(repoRoot, id)
      if (checkCleanOnly && await git(tree.path, ['status', '--porcelain', '--ignored=matching', '--untracked-files=normal'])) continue
      if (eligible && !eligible(id)) continue
      await this.removeWorktree(repoRoot, id)
      removed.push(id)
      onRemoved?.(id, tree.path)
    }
    return removed
  }
  async getWorktreeDiff(worktreePath: string, { baseBranch = 'main', maxChars = 12000, signal }: { baseBranch?: string; maxChars?: number; signal?: AbortSignal } = {}) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 0) throw new Error('Invalid maxChars')
    const base = await baseCommit(worktreePath, baseBranch, signal)
    const statusShort = (await git(worktreePath, ['status', '--porcelain=v1', '-uall'], signal)).trimEnd()
    // Keep base-to-index and index-to-worktree changes visible even when they cancel.
    const comparisons = [['--cached', base], []]
    const changed = new Set<string>()
    for (const args of comparisons) {
      const names = await git(worktreePath, ['diff', '--name-only', '--no-renames', '-z', ...args, '--'], signal)
      for (const file of names.split('\0').filter(Boolean)) changed.add(file)
    }
    const others = await git(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'], signal)
    const untracked = others.split('\0').filter(Boolean)
    const changedFiles = [...new Set([...changed, ...untracked])]
    let diff = ''
    let truncated = false
    const append = (chunk: string) => {
      const remaining = maxChars - diff.length
      if (chunk.length > remaining) truncated = true
      diff += chunk.slice(0, remaining)
    }
    for (const args of comparisons) {
      await git(worktreePath, ['diff', '--no-ext-diff', ...args, '--'], signal, append)
    }
    for (const file of untracked) {
      if (truncated) break
      // --no-index exits 1 when the inputs differ, including a new empty file.
      await git(worktreePath, ['diff', '--no-index', '--no-ext-diff', '--', '/dev/null', file === '-' ? './-' : file], signal, append, 1)
    }
    return { statusShort, diff, truncated, changedFiles }
  }

  async runVerify(worktreePath: string, { command = 'pnpm', args = ['verify'], timeoutMs = 180000,
    maxOutputChars = 8000, env, signal }: { command?: string, args?: string[], timeoutMs?: number,
      maxOutputChars?: number, env?: Record<string, string>, signal?: AbortSignal } = {}) {
    let output = ''
    let truncated = false
    // Windows package-manager installs commonly expose pnpm.cmd. Only this fixed
    // invocation goes through cmd.exe; caller-supplied arguments stay literal.
    const defaultVerify = process.platform === 'win32' && command === 'pnpm' && args.length === 1 && args[0] === 'verify'
    const result = await runner.run({ command: defaultVerify ? join(process.env.SystemRoot!, 'System32', 'cmd.exe') : command,
      args: defaultVerify ? ['/d', '/c', 'pnpm verify'] : args, cwd: worktreePath, env, timeoutMs, maxOutputChars, signal,
      onOutput({ chunk }) {
        truncated ||= output.length + chunk.length > maxOutputChars
        output += chunk.slice(0, maxOutputChars - output.length)
      } })
    return { ok: result.ok, exitCode: result.exitCode, signal: result.signal, durationMs: result.durationMs, output, truncated }
  }

  async removeWorktree(repoRoot: string, taskId: string, { force = false, deleteBranch = false, worktreesRoot }:
    { force?: boolean, deleteBranch?: boolean, worktreesRoot?: string } = {}) {
    const target = await location(repoRoot, taskId, worktreesRoot)
    await git(repoRoot, ['worktree', 'remove', ...(force ? ['--force'] : []), '--', target.worktreePath])
    if (deleteBranch) await git(repoRoot, ['branch', force ? '-D' : '-d', '--', target.branch])
  }
}

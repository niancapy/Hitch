import { execFile } from 'node:child_process'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { WorktreeManager } from '../src/worktree-manager.js'

const exec = promisify(execFile)
const manager = new WorktreeManager()
let repoRoot: string
const git = async (args: string[], cwd = repoRoot) =>
  (await exec('git', args, { cwd, timeout: 5000, killSignal: 'SIGKILL' })).stdout.trimEnd()
const create = (taskId: string) => manager.createWorktree({ repoRoot, taskId })

beforeEach(async () => {
  repoRoot = await mkdtemp(join(tmpdir(), 'hitch-drivers-'))
  await git(['init', '-b', 'main'])
  await git(['config', 'core.autocrlf', 'false'])
  await writeFile(join(repoRoot, 'tracked'), 'base\n')
  await git(['add', '--', 'tracked'])
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-m', 'base'])
})

afterEach(async () => {
  await rm(repoRoot, { recursive: true, force: true })
})

it.each(['', '../outside', 'two words', 'a;b', 'a\n'])('rejects taskId %j', async taskId => {
  await expect(create(taskId)).rejects.toThrow(/taskId/)
  await expect(manager.removeWorktree(repoRoot, taskId)).rejects.toThrow(/taskId/)
})

it('only prunes clean managed worktrees and preserves branches and the primary checkout', async () => {
  const clean = await create('clean')
  const dirty = await create('dirty')
  await create('active')
  await writeFile(join(dirty.worktreePath, 'local'), 'keep')
  await git(['worktree', 'add', '-b', 'unrelated', join(repoRoot, '.runtime/worktrees/other')])
  expect(await manager.pruneStaleWorktrees({ repoRoot, retainTaskIds: new Set(['active']), checkCleanOnly: true })).toEqual(['clean'])
  expect(await git(['branch', '--show-current'])).toBe('main')
  expect(await git(['branch', '--list', clean.branch])).toContain(clean.branch)
  expect(await readFile(join(dirty.worktreePath, 'local'), 'utf8')).toBe('keep')
  expect(await manager.listWorktrees(repoRoot)).toHaveLength(4)
})

it('isolates simultaneous worktrees and removes only the requested branches', async () => {
  const [a, b] = await Promise.all([create('a_1'), create('b-2')])
  for (const tree of [a, b]) {
    expect(tree.worktreePath).toBe(join(repoRoot, '.runtime/worktrees', tree.taskId))
    expect(tree.baseCommit).toBe(await git(['rev-parse', 'main']))
    expect(await manager.listWorktrees(repoRoot)).toContainEqual({ path: tree.worktreePath, head: tree.baseCommit,
      branch: 'refs/heads/' + tree.branch, detached: false, bare: false })
    expect(tree.branch).toBe('hitch-dev/' + tree.taskId)
    expect(await git(['branch', '--show-current'], tree.worktreePath)).toBe(tree.branch)
  }
  await writeFile(join(a.worktreePath, 'tracked'), 'edited')
  expect(await readFile(join(b.worktreePath, 'tracked'), 'utf8')).toBe('base\n')
  await git(['restore', '--', 'tracked'], a.worktreePath)
  await manager.removeWorktree(repoRoot, a.taskId)
  await manager.removeWorktree(repoRoot, b.taskId, { deleteBranch: true })
  expect(await git(['branch', '--list', 'hitch-dev/*'])).toContain(a.branch)
  expect(await git(['branch', '--list', b.branch])).toBe('')
  for (const tree of [a, b]) await expect(access(tree.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' })
  expect((await git(['worktree', 'list'])).split('\n')).toHaveLength(1)
})

it('reads tracked and untracked changes against the base without staging files', async () => {
  await git(['branch', 'release'])
  const { worktreePath } = await manager.createWorktree({ repoRoot, taskId: 'diff', baseBranch: 'release' })
  await writeFile(join(worktreePath, 'tracked'), 'edited\n')
  await writeFile(join(worktreePath, '-new file'), 'added\n')
  await writeFile(join(worktreePath, 'empty'), '')
  await writeFile(join(worktreePath, 'staged'), 'in index')
  await git(['add', '--', 'staged'], worktreePath)
  const full = await manager.getWorktreeDiff(worktreePath, { baseBranch: 'release' })
  expect(full.changedFiles.sort()).toEqual(['-new file', 'empty', 'staged', 'tracked'])
  expect(full.statusShort).toContain('?? "-new file"')
  expect(full.diff).toContain('b/empty')
  expect(full.diff).toContain('+in index')
  expect(full.diff).toContain('+added')
  expect(full.diff).toContain('+edited')
  expect(full.truncated).toBe(false)
  const limited = await manager.getWorktreeDiff(worktreePath, { maxChars: 35 })
  expect(limited.diff).toBe(full.diff.slice(0, 35))
  expect(limited.truncated).toBe(true)
  expect(await git(['diff', '--cached', '--name-only'], worktreePath)).toBe('staged')
})

it('reports success, nonzero exit and bounded verify output', async () => {
  const { worktreePath } = await create('verify')
  const verify = (script: string) => manager.runVerify(worktreePath, { command: process.execPath, args: ['-e', script] })
  const result = await verify("process.stdout.write('x'.repeat(20000) + 'end')")
  expect(result).toMatchObject({ ok: true, exitCode: 0, output: 'x'.repeat(8000), truncated: true })
  expect(result.durationMs).toBeGreaterThan(0)
  expect(await verify("console.error('failed'); process.exitCode = 7")).toMatchObject({
    ok: false, exitCode: 7, output: 'failed\n',
  })
})

it.each(['nonzero exit', 'timeout'])('terminates same-group descendants on %s', async failure => {
  const { worktreePath } = await create('cleanup')
  const timeout = failure === 'timeout'
  const script = `const { spawn } = require('node:child_process')
    const child = spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').writeFileSync('leak', 'alive'), 900)"], { stdio: 'ignore' })
    child.unref()
    console.log(process.pid, child.pid)
    ${timeout ? 'setInterval(() => {}, 1000)' : 'process.exitCode = 7'}`
  const result = await manager.runVerify(worktreePath, {
    command: process.execPath, args: ['-e', script], timeoutMs: timeout ? 500 : 5000,
  })
  expect(result).toMatchObject({ ok: false, exitCode: timeout ? null : 7 })
  if (timeout) expect(result.signal).toBe(process.platform === 'win32' ? 'SIGKILL' : 'SIGTERM')
  const pids = result.output.trimStart().split('\n', 1).flatMap(line => line.split(' ').map(Number))
  expect(pids).toHaveLength(2)
  await new Promise(resolve => setTimeout(resolve, 1100))
  await expect(access(join(worktreePath, 'leak'))).rejects.toMatchObject({ code: 'ENOENT' })
  for (const pid of pids) {
    expect(pid).toBeGreaterThan(0)
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
  }
})

it.each(['-main', 'main branch', 'main..next', ''])('rejects baseBranch %j', async baseBranch => {
  await expect(manager.createWorktree({ repoRoot, taskId: 'ref', baseBranch })).rejects.toThrow()
  await expect(manager.getWorktreeDiff(repoRoot, { baseBranch })).rejects.toThrow()
})

it('rejects symlinks at the worktree boundary', async () => {
  const { symlink, mkdir } = await import('node:fs/promises')
  const root = join(repoRoot, 'trees')
  await mkdir(root)
  await symlink(repoRoot, join(root, 'redirect'), 'dir')
  await expect(manager.createWorktree({ repoRoot, taskId: 'redirect', worktreesRoot: root })).rejects.toThrow(/Symlink/)
  await expect(manager.removeWorktree(repoRoot, 'redirect', { worktreesRoot: root, force: true })).rejects.toThrow(/Symlink/)
})

it('shows both index and working tree edits when their net change is empty', async () => {
  const { worktreePath } = await create('index')
  const path = join(worktreePath, 'tracked')
  await writeFile(path, 'index only\n')
  await git(['add', '--', 'tracked'], worktreePath)
  await writeFile(path, 'base\n')
  const result = await manager.getWorktreeDiff(worktreePath)
  expect(result.statusShort).toBe('MM tracked')
  expect(result.changedFiles).toEqual(['tracked'])
  expect(result.diff).toContain('-base\n+index only')
  expect(result.diff).toContain('-index only\n+base')
})

it('reads the contents of an untracked file named dash', async () => {
  const { worktreePath } = await create('dash')
  await writeFile(join(worktreePath, '-'), 'dash contents\n')
  const result = await manager.getWorktreeDiff(worktreePath)
  expect(result.changedFiles).toEqual(['-'])
  expect(result.diff).toContain('+dash contents')
})

it('uses the local branch for creation and diff when a tag shares its name', async () => {
  await git(['tag', 'main'])
  await writeFile(join(repoRoot, 'tracked'), 'branch tip\n')
  await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '-am', 'advance'])
  const branchTip = await git(['rev-parse', 'refs/heads/main'])
  const tree = await create('branch')
  expect(tree.baseCommit).toBe(branchTip)
  expect(await git(['rev-parse', 'HEAD'], tree.worktreePath)).toBe(branchTip)
  expect(await manager.getWorktreeDiff(tree.worktreePath)).toMatchObject({ changedFiles: [], diff: '' })
})

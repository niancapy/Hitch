import { spawn } from 'node:child_process'
import { join, resolve } from 'node:path'
import { processGroup, signalGroup } from './process-group.js'

function worktreeLocation(repoRoot: string, taskId: string) {
  if (typeof taskId !== 'string' || !taskId || /[^a-zA-Z0-9_-]/.test(taskId)) {
    throw new Error('Invalid taskId: expected letters, digits, underscores or hyphens')
  }
  return { taskId, branch: 'hitch-dev/' + taskId, worktreePath: resolve(repoRoot, '.runtime/worktrees', taskId) }
}

function run(command: string, args: string[], cwd: string, timeoutMs: number,
  stdout: (chunk: string) => void, stderr: (chunk: string) => void, expectedCode = 0) {
  return new Promise<{ exitCode: number | null, error?: string }>((done, reject) => {
    const group = processGroup(command, args)
    const child = spawn(group.command, group.args, {
      cwd, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout.setEncoding('utf8').on('data', stdout)
    child.stderr.setEncoding('utf8').on('data', stderr)
    let error: string | undefined
    let timedOut = false
    child.once('error', cause => { error = cause.message })
    let treeKilled: Promise<void> | undefined
    const killGroup = () => {
      // The leader may have exited while a descendant still holds the output pipes.
      if (group.stop) {
        treeKilled = group.stop(child)
        void treeKilled.catch(reject)
        return
      }
      try {
        signalGroup(child, 'SIGKILL')
      } catch (cause) {
        reject(cause)
      }
    }
    const timer = setTimeout(() => {
      timedOut = true
      error = command + ' timed out after ' + timeoutMs + 'ms'
      killGroup()
    }, timeoutMs)
    child.once('exit', exitCode => {
      if (exitCode !== expectedCode && !error) killGroup()
    })
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer)
      const finish = async () => {
        if (group.stop) await group.stop(child)
        await treeKilled
        done({
          exitCode: timedOut ? null : exitCode,
          error: error ?? (signal ? command + ' terminated by ' + signal : undefined),
        })
      }
      void finish().catch(reject)
    })
  })
}

async function git(cwd: string, args: string[], onOutput?: (chunk: string) => void, expectedCode = 0) {
  let output = ''
  let stderr = ''
  const result = await run('git', args, cwd, 30000,
    onOutput ?? (chunk => { output += chunk }), chunk => { stderr = (stderr + chunk).slice(-4000) }, expectedCode)
  if (result.error || result.exitCode !== expectedCode) {
    throw new Error(result.error ?? ('git ' + args[0] + ' exited ' + result.exitCode + ': ' + stderr.trim()))
  }
  return output
}

export class WorktreeManager {
  async createWorktree({ repoRoot, taskId, baseBranch = 'main' }: {
    repoRoot: string, taskId: string, baseBranch?: string
  }) {
    const location = worktreeLocation(repoRoot, taskId)
    await git(repoRoot, ['worktree', 'add', '-b', location.branch, '--', location.worktreePath, baseBranch])
    return location
  }

  async getWorktreeDiff(worktreePath: string, { baseBranch = 'main', maxChars = 12000 } = {}) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 0) throw new Error('Invalid maxChars')
    const base = (await git(worktreePath, ['rev-parse', '--verify', '--end-of-options', baseBranch + '^{commit}'])).trim()
    const statusShort = (await git(worktreePath, ['status', '--porcelain=v1', '-uall'])).trimEnd()
    const files = await git(worktreePath, ['diff', '--name-only', '--no-renames', '-z', base, '--'])
    const others = await git(worktreePath, ['ls-files', '--others', '--exclude-standard', '-z'])
    const untracked = others.split('\0').filter(Boolean)
    const changedFiles = [...new Set([...files.split('\0').filter(Boolean), ...untracked])]
    let diff = ''
    let truncated = false
    const append = (chunk: string) => {
      const remaining = maxChars - diff.length
      if (chunk.length > remaining) truncated = true
      diff += chunk.slice(0, remaining)
    }
    await git(worktreePath, ['diff', '--no-ext-diff', base, '--'], append)
    for (const file of untracked) {
      if (truncated) break
      // --no-index exits 1 when the inputs differ, including a new empty file.
      await git(worktreePath, ['diff', '--no-index', '--no-ext-diff', '--', '/dev/null', './' + file], append, 1)
    }
    return { statusShort, diff, truncated, changedFiles }
  }

  async runVerify(worktreePath: string, { command = 'pnpm', args = ['verify'], timeoutMs = 180000 } = {}) {
    const start = Date.now()
    let output = ''
    const append = (chunk: string) => { output = (output + chunk).slice(-4000) }
    // Windows package-manager installs commonly expose pnpm.cmd. Only this fixed
    // invocation goes through cmd.exe; caller-supplied arguments stay literal.
    const defaultVerify = process.platform === 'win32' && command === 'pnpm' && args.length === 1 && args[0] === 'verify'
    const runCommand = defaultVerify ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe') : command
    const runArgs = defaultVerify ? ['/d', '/c', 'pnpm verify'] : args
    const { exitCode, error } = await run(runCommand, runArgs, worktreePath, timeoutMs, append, append)
    if (error) append('\n' + error)
    return { ok: !error && exitCode === 0, exitCode, durationMs: Date.now() - start, output }
  }

  async removeWorktree(repoRoot: string, taskId: string, { deleteBranch = false } = {}) {
    const { branch, worktreePath } = worktreeLocation(repoRoot, taskId)
    await git(repoRoot, ['worktree', 'remove', '--', worktreePath])
    if (deleteBranch) await git(repoRoot, ['branch', '-d', '--', branch])
  }
}

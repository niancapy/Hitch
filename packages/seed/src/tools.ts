import { execFile } from 'node:child_process'
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, join, normalize, resolve, sep, win32 } from 'node:path'
import { promisify } from 'node:util'
import type { AgentTool, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core'
import { z } from 'zod'
import { AcpSessionDriver, type AcpPreset, type PromptHandlers } from './acp-driver.js'
import { WorktreeManager } from './worktree.js'

const git = promisify(execFile)
const task = z.object({ taskId: z.string().regex(/^[a-zA-Z0-9_-]+$/) })
const memory = z.object({ path: z.string().min(1) })
const protectedFiles = new Set(['AGENTS.md', 'CLAUDE.md', 'scripts/promote.sh', 'scripts/rollback.sh'])
const samePath = (left: string, right: string) =>
  process.platform === 'win32'
    ? normalize(left).toLowerCase() === normalize(right).toLowerCase()
    : normalize(left) === normalize(right)

export function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function memoryPath(vaultDir: string, path: string, writing: boolean) {
  const parts = path.split(/[/\\]/)
  if (win32.isAbsolute(path) || parts.includes('..')) throw new Error('Invalid memory path')
  if (writing) await mkdir(vaultDir, { recursive: true })
  const root = join(await realpath(vaultDir), 'memory')
  let current = root
  for (const part of ['', ...parts]) {
    current = join(current, part)
    try {
      await lstat(current)
    } catch (error) {
      if (writing && missing(error)) continue
      throw error
    }
    // Resolve existing links separately so a dangling link is never treated as a new file.
    current = await realpath(current)
    if (current !== root && !current.startsWith(root + sep)) throw new Error('Path outside memory')
  }
  return current
}

export async function readMemory(vaultDir: string, path: string) {
  return readFile(await memoryPath(vaultDir, path, false), 'utf8')
}

function result(details: unknown, text = JSON.stringify(details)) {
  return { content: [{ type: 'text' as const, text }], details }
}

function tool<S extends z.ZodObject>(
  name: string, description: string, schema: S,
  run: (params: z.output<S>, signal?: AbortSignal, update?: AgentToolUpdateCallback<unknown>) => Promise<ReturnType<typeof result>>,
): AgentTool<object, unknown> {
  return {
    name, label: name, description, parameters: z.toJSONSchema(schema),
    execute: (_id, args, signal, update) => run(schema.parse(args), signal, update),
  }
}

export function createTools(options: {
  repoRoot: string, vaultDir: string, preset: () => AcpPreset, onPermission?: (
    request: Parameters<NonNullable<PromptHandlers['onPermission']>>[0], signal: AbortSignal
  ) => ReturnType<NonNullable<PromptHandlers['onPermission']>>
}) {
  const { repoRoot, vaultDir } = options
  const manager = new WorktreeManager()
  async function locate(taskId: string, create = false) {
    const worktreePath = resolve(repoRoot, '.runtime/worktrees', taskId)
    const expectedRealPath = resolve(await realpath(repoRoot), '.runtime/worktrees', taskId)
    const branch = 'hitch-dev/' + taskId
    const { stdout } = await git('git', ['worktree', 'list', '--porcelain', '-z'], { cwd: repoRoot, timeout: 30000 })
    const registered = stdout.split('\0\0').some(entry => {
      const fields = entry.split('\0')
      const entryPath = fields.find(field => field.startsWith('worktree '))?.slice('worktree '.length)
      return entryPath !== undefined
        && (samePath(entryPath, worktreePath) || samePath(entryPath, expectedRealPath))
        && fields.includes('branch refs/heads/' + branch)
    })
    if (registered && samePath(await realpath(worktreePath), expectedRealPath)) return { taskId, worktreePath, branch }
    if (create) return manager.createWorktree({ repoRoot, taskId })
    throw new Error('Missing task worktree: ' + taskId)
  }
  return [
    tool('memory_read', 'Read a file relative to vault/memory.', memory,
      async ({ path }) => result(undefined, await readMemory(vaultDir, path))),
    tool('memory_write', 'Write a file relative to vault/memory.', memory.extend({ content: z.string() }),
      async ({ path, content }) => {
        const file = await memoryPath(vaultDir, path, true)
        await mkdir(dirname(file), { recursive: true })
        await writeFile(file, content)
        return result({ path })
      }),
    tool('dispatch_coder', 'Run a coding prompt in the task worktree.', task.extend({ prompt: z.string().min(1) }),
      async ({ taskId, prompt }, signal, update) => {
        const location = await locate(taskId, true)
        const driver = new AcpSessionDriver(options.preset())
        const permissions = new AbortController()
        try {
          await driver.start()
          const sessionId = await driver.createSession({ cwd: location.worktreePath })
          let output = ''
          const response = await driver.prompt(prompt, {
            signal, onPermission: request => options.onPermission?.(request, permissions.signal) ?? null,
            onUpdate(event) {
              const chunk = z.object({ type: z.literal('text'), text: z.string() }).safeParse(event.content)
              if (chunk.success && event.sessionUpdate === 'agent_message_chunk') output += chunk.data.text
              update?.(result(event, chunk.success ? chunk.data.text : JSON.stringify(event)))
            },
          })
          return result({ ...location, sessionId, output, ...response })
        } finally {
          permissions.abort()
          await driver.close()
        }
      }),
    tool('verify_worktree', 'Run pnpm verify in the task worktree.', task, async ({ taskId }) => {
      const verification = await manager.runVerify((await locate(taskId)).worktreePath)
      return { ...result(verification), isError: !verification.ok }
    }),
    tool('inspect_diff', 'Inspect changes against main and report touched protected paths.', task, async ({ taskId }) => {
      const { worktreePath } = await locate(taskId)
      const diff = await manager.getWorktreeDiff(worktreePath)
      const migrations = diff.changedFiles.filter(file => /(?:^|\/)migrations\/.*\.sql$/i.test(file))
      const historical = migrations.length ? (await git('git', [
        '--literal-pathspecs', 'ls-tree', '-rz', '--name-only', 'main', '--', ...migrations,
      ], { cwd: worktreePath, timeout: 30000 })).stdout.split('\0') : []
      const touchedProtectedPaths = diff.changedFiles.filter(file =>
        protectedFiles.has(file) || file.startsWith('packages/seed/') || historical.includes(file))
      return result({ ...diff, touchedProtectedPaths })
    }),
  ] as const
}

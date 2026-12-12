import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { compileRole, loadVault, materializeWorkspaceFiles, writeConfigSnapshot, type SecretProvider } from '@hitch/core-assets'
import { AcpSessionDriver, evaluatePermission, selectPermissionOption, PtyFallbackDriver, resolvePtyFallbackPreset, WorktreeManager,
  type PromptHandlers } from '@hitch/core-drivers'
import type { Role } from '@hitch/shared'
import type { DaemonClient, Completion, Job } from './client.js'
import type { WorkerConfig } from './config.js'

export interface ExecutorOptions {
  repoRulesMd?: string
  secretProvider?: SecretProvider
  driverFactory?(role: Role): Pick<AcpSessionDriver, 'start' | 'createSession' | 'prompt' | 'close'>
}
export async function execute(config: WorkerConfig, job: Job, client: DaemonClient, stop: AbortSignal,
  options: ExecutorOptions): Promise<Completion> {
  const vault = loadVault(config.vaultDir)
  const role = vault.roles.get(job.roleId)
  if (!role) throw new Error('Unknown worker role: ' + job.roleId)
  const limits = role.permissions.limits
  const timeoutMs = Math.min(limits.timeout_sec, job.timeoutSec ?? Infinity) * 1000
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(1, deadline - Date.now())
  const abort = new AbortController()
  const signal = AbortSignal.any([stop, abort.signal])
  const timer = setTimeout(() => abort.abort(new Error('Exceeded timeoutSec')), timeoutMs)
  const trees = new WorktreeManager()
  let driver: ReturnType<NonNullable<ExecutorOptions['driverFactory']>> | undefined
  let ephemeral: string | undefined
  let events = Promise.resolve()
  let turns = 0, warnedCost = false
  let cost: number | undefined
  const artifacts: NonNullable<Completion['artifacts']> = []
  const emit = (type: string, payload: unknown) => {
    events = events.then(async () => { signal.throwIfAborted(); await client.event(job.jobId, type, payload, signal) })
    void events.catch(error => abort.abort(error))
  }
  const update: NonNullable<PromptHandlers['onUpdate']> = item => {
    emit('driver_update', item)
    if (item.sessionUpdate === 'tool_call' && ++turns > Math.min(job.maxTurns ?? Infinity, limits.max_turns))
      abort.abort(new Error('Exceeded maxTurns'))
    if (item.sessionUpdate === 'usage_update') {
      const usage = z.object({ cost_usd: z.number().nonnegative().optional(),
        cost: z.object({ amount: z.number().nonnegative(), currency: z.string() }).optional() }).parse(item)
      const usd = usage.cost_usd ?? (usage.cost?.currency === 'USD' ? usage.cost.amount : undefined)
      if (usd === undefined) {
        if (!warnedCost) emit('cost_warning', { message: 'Usage update has no USD cost' })
        warnedCost = true
        return
      }
      cost = (cost ?? 0) + usd
      if (cost > Math.min(job.maxCostUsd ?? Infinity, limits.max_cost_usd)) abort.abort(new Error('Exceeded maxCostUsd'))
    }
  }
  const close = () => { void driver?.close() }
  signal.addEventListener('abort', close, { once: true })
  try {
    signal.throwIfAborted()
    const url = new URL('/mcp', config.daemonUrl)
    url.protocol = 'http:'
    url.port = String(job.blackboard.port)
    const repoRulesMd = options.repoRulesMd ?? await readFile(join(config.repoRoot, 'AGENTS.md'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return undefined
    })
    const compiled = compileRole(vault, { roleId: role.id, repoRulesMd, secretProvider: options.secretProvider, resolveSecrets: true,
      builtinBlackboard: { url: url.href, token: job.blackboard.token } })
    if (compiled.compiledConfigHash !== job.compiledConfigHash) throw new Error('Worker role differs from dispatch snapshot')
    writeConfigSnapshot(join(config.runtimeDir, 'snapshots'), compiled)
    let cwd = config.repoRoot
    if (role.workspace.isolation === 'git_worktree')
      cwd = (await trees.createWorktree({ repoRoot: cwd, taskId: job.taskId, signal, worktreesRoot: join(config.runtimeDir, 'worktrees') })).worktreePath
    if (role.workspace.isolation === 'ephemeral_tmp') cwd = ephemeral = await mkdtemp(join(tmpdir(), 'hitch-job-'))
    if (role.workspace.isolation !== 'readonly') materializeWorkspaceFiles(cwd, compiled.snapshot.workspaceFiles)
    const prompt = [compiled.snapshot.systemPrompt, job.goal_md, job.prompt].filter(Boolean).join('\n\n')
    const servers = compiled.runtime!.mcpServers
    for (const binding of role.mcps) {
      const server = servers[binding.id]
      if (server && (server.tool_filter?.allow || server.tool_filter?.deny?.length ||
        (role.runtime.driver === 'acp' && !server.acp_passthrough))) {
        if (binding.required !== false) throw new Error('Unsupported MCP binding: ' + binding.id)
        delete servers[binding.id]
      }
    }
    signal.throwIfAborted()
    emit('status', { status: 'running' })
    if (role.runtime.driver === 'acp') {
      const provider = compiled.snapshot.acpProvider
      driver = options.driverFactory?.(role) ?? new AcpSessionDriver(provider
        ? { command: provider.command, args: provider.args, env: compiled.runtime!.resolvedEnv } : role.runtime.cli_preset!)
      await driver.start({ timeoutMs: remaining() })
      signal.throwIfAborted()
      await driver.createSession({ cwd, mcpServers: servers, timeoutMs: remaining() })
      const { stopReason } = await driver.prompt(prompt, { signal, timeoutMs: remaining(), onUpdate: update,
        onPermission: req => typeof req.toolCall.action === 'string'
          ? selectPermissionOption(evaluatePermission(role.permissions, req.toolCall.action), req) : null })
      if (stopReason === 'refusal') throw new Error('ACP refusal')
      if (stopReason === 'cancelled') abort.abort(new Error('ACP cancelled'))
      await driver.close()
    } else if (role.runtime.driver === 'pty_fallback') {
      let partial = ''
      const line = (s: string) => {
        if (!s.trimStart().startsWith('{')) return
        let json: unknown
        try { json = JSON.parse(s) } catch (error) { if (error instanceof SyntaxError) return; throw error }
        const parsed = z.looseObject({ sessionUpdate: z.string() }).safeParse(json)
        if (parsed.success) update(parsed.data)
      }
      const name = role.runtime.cli_preset!
      const preset = resolvePtyFallbackPreset(name === 'codex' || name === 'antigravity' ? name : { command: name })
      const res = await new PtyFallbackDriver().run({ ...preset, cwd, stdin: prompt,
        env: { HITCH_MCP_SERVERS: JSON.stringify(servers) }, signal, timeoutMs: remaining(), onOutput: out => {
          emit('driver_output', out)
          if (out.stream !== 'stdout') return
          const lines = (partial + out.chunk).split('\n')
          partial = lines.pop()!
          for (const s of lines) line(s)
        } })
      if (partial) line(partial)
      if (res.timedOut) abort.abort(new Error('Exceeded timeoutSec'))
      if (!res.ok) throw new Error('PTY exited with ' + res.exitCode)
    } else throw new Error('Unsupported remote driver: ' + role.runtime.driver)
    await events
    signal.throwIfAborted()
    if (job.verifyAfter) {
      const res = await trees.runVerify(cwd, { timeoutMs: remaining(), signal })
      artifacts.push({ kind: 'test_log', title: 'verify', content_md: res.output })
      if (!res.ok) throw new Error('Worktree verification failed')
    }
    signal.throwIfAborted()
    const changes = ephemeral ? undefined : await trees.getWorktreeDiff(cwd, { signal })
    let diffSummary = changes && [changes.changedFiles.join('\n'), changes.statusShort, changes.diff].filter(Boolean).join('\n\n')
    signal.throwIfAborted()
    const maxSummaryChars = 32000
    if (changes && diffSummary && (diffSummary.length > maxSummaryChars || changes.truncated)) {
      const suffix = '\n' + changes.changedFiles.length + ' changed files ... (truncated)'
      diffSummary = diffSummary.slice(0, maxSummaryChars - suffix.length) + suffix
    }
    return { status: 'succeeded', artifacts, diffSummary, costUsd: cost }
  } catch (error) {
    if (error instanceof Error && /^(initialize|session\/new|session\/prompt) timed out$/.test(error.message))
      abort.abort(new Error('Exceeded timeoutSec'))
    const cause: unknown = signal.aborted ? signal.reason : error
    return { status: signal.aborted ? 'aborted' : 'failed', artifacts, costUsd: cost,
      errorSummary: cause instanceof Error ? cause.message : String(cause) }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', close)
    try { await driver?.close(); await Promise.allSettled([events]) }
    finally { if (ephemeral) await rm(ephemeral, { recursive: true, force: true }) }
  }
}

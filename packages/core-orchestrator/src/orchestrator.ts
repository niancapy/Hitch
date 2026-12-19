import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { compileRole, materializeWorkspaceFiles, writeConfigSnapshot, type SecretProvider, type Vault } from '@hitch/core-assets'
import { startBlackboardMcpServer, type Blackboard } from '@hitch/core-blackboard'
import { AcpSessionDriver, PtyFallbackDriver, WorktreeManager, type PromptHandlers } from '@hitch/core-drivers'
import { ArtifactKindSchema, type Role, type Task } from '@hitch/shared'
import { z } from 'zod'
import { ApprovalGate } from './approval-gate.js'
import { terminal, validatePlaybook, type Playbook, type Stage } from './playbook.js'
import { nextStage } from './state-machine.js'

type Mcp = Awaited<ReturnType<typeof startBlackboardMcpServer>>
type Driver = Pick<AcpSessionDriver, 'start' | 'createSession' | 'prompt' | 'close'>
type Update = Parameters<NonNullable<PromptHandlers['onUpdate']>>[0]
type RoleStage = Extract<Stage, { kind: 'role' }>
export interface OrchestratorOptions {
  vault: Vault
  board: Blackboard
  repoRoot: string
  snapshotsDir: string
  worktreeManager?: Pick<WorktreeManager, 'createWorktree' | 'runVerify'>
  driverFactory?(role: Role): Driver
  blackboardMcp?: Pick<Mcp, 'url' | 'issueToken' | 'revokeToken'>
  secretProvider?: SecretProvider
  nodeId?: string
  repoRulesMd?: string
  approvalGate?: ApprovalGate
  estimateCost?(update: Update): number
}
const signalData = z.object({ outcome: z.enum(['ready_for_next', 'needs_human_input', 'blocked']), summary: z.string() })
const taskInput = z.union([z.strictObject({ taskId: z.string() }), z.strictObject({
  title: z.string(), goal_md: z.string(), created_by: z.string(),
})])

export class Orchestrator {
  readonly approvalGate: ApprovalGate
  private worktrees: NonNullable<OrchestratorOptions['worktreeManager']>
  private active = new Set<string>()
  constructor(private options: OrchestratorOptions) {
    this.approvalGate = options.approvalGate ?? new ApprovalGate(options.board)
    this.worktrees = options.worktreeManager ?? new WorktreeManager()
  }

  private events(taskId: string) {
    const result = []
    let afterSeq = 0
    while (true) {
      const page = this.options.board.events.listAfterSeq({ taskId, afterSeq })
      result.push(...page)
      if (page.length < 200) return result
      afterSeq = page[page.length - 1]!.seq
    }
  }

  async runPlaybook(value: Playbook, input: z.input<typeof taskInput>, signal?: AbortSignal) {
    const { board, vault, repoRoot } = this.options
    const book = validatePlaybook(value, vault)
    const data = taskInput.parse(input)
    const task = 'taskId' in data ? board.tasks.getById(data.taskId) :
      board.tasks.create({ ...data, playbook_id: book.id, repo_path: repoRoot, current_stage: book.initial_stage })
    if (!task || task.playbook_id !== book.id) throw new Error('Task or playbook mismatch')
    if (terminal.safeParse(task.status).success) return task
    if (this.active.has(task.id)) throw new Error('Playbook already running')
    this.active.add(task.id)
    try {
      // Requeued work starts a new playbook invocation in the same worktree.
      const history = task.status === 'queued' ? [] : this.events(task.id).filter(e => e.event_type === 'stage_transition')
      let count = history.length
      let note = history.length ? z.object({ note: z.string().optional() }).parse(JSON.parse(history.at(-1)!.payload_json)).note : undefined
      let current = task.current_stage === 'init' ? book.initial_stage : task.current_stage
      while (true) {
        signal?.throwIfAborted()
        const stage = book.stages.find(stage => stage.id === current)
        if (!stage) throw new Error('Unknown persisted stage: ' + current)
        const row = board.tasks.update(task.id, { current_stage: current,
          ...(stage.kind === 'role' && { status: 'running' as const }),
          assigned_role_id: stage.kind === 'role' ? stage.role_id : null })
        let step
        if (stage.kind === 'role') {
          const result = await this.execute(row, stage, note, signal)
          step = nextStage(book, stage, result.outcome, count)
        } else {
          const approval = await this.approvalGate.requestApproval({ taskId: task.id, source: 'playbook_gate',
            actionSummary: stage.action_summary, payload: { stage: current }, signal }).waitForDecision()
          if (approval.status === 'pending') return board.tasks.getById(task.id)!
          signal?.throwIfAborted()
          const latest = board.tasks.getById(task.id)!
          if (terminal.safeParse(latest.status).success) return latest
          step = nextStage(book, stage, z.enum(['approved','rejected','expired']).parse(approval.status), count,
            approval.decision_note ?? undefined)
        }
        board.events.append({ task_id: task.id, event_type: 'stage_transition',
          payload_json: JSON.stringify({ from: current, to: step.target, note: step.note }) })
        if (step.kind === 'terminal') return board.tasks.update(task.id, { current_stage: step.target,
          status: step.target, assigned_role_id: null })
        current = step.target
        note = step.note
        count++
      }
    } catch (error) {
      board.tasks.updateStatus(task.id, signal?.aborted ? 'cancelled' : 'failed')
      throw error
    } finally { this.active.delete(task.id) }
  }

  private async execute(task: Task, stage: RoleStage, note?: string, signal?: AbortSignal) {
    const { vault, board, snapshotsDir, secretProvider } = this.options
    const repoRoot = task.repo_path ?? this.options.repoRoot
    const repoRulesMd = repoRoot === this.options.repoRoot ? this.options.repoRulesMd :
      await readFile(join(repoRoot, 'AGENTS.md'), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
    const role = vault.roles.get(stage.role_id)!
    if (role.workspace.isolation === 'git_worktree' && !task.worktree_path) {
      const tree = await this.worktrees.createWorktree({ repoRoot, taskId: task.id })
      task = board.tasks.update(task.id, { branch_name: tree.branch, worktree_path: tree.worktreePath })
    }
    const cwd = task.worktree_path ?? repoRoot
    const acp = role.runtime.driver === 'acp'
    const builtin = '_hitch_blackboard'
    const registryEntry = vault.registry.servers[builtin]
    if (!registryEntry || !('builtin' in registryEntry)) throw new Error('Missing builtin Blackboard MCP')
    const warnings: string[] = []
    const bindings = role.mcps.filter(binding => {
      const spec = vault.registry.servers[binding.id]
      if (!acp || !spec || spec.acp_passthrough || binding.required !== false || binding.id === builtin) return true
      warnings.push(binding.id + ': ACP passthrough disabled')
      return false
    })
    if (!bindings.some(b => b.id === builtin)) bindings.push({ id: builtin, required: true })
    const roles = new Map(vault.roles).set(role.id, { ...role, mcps: bindings })
    const effective = { ...vault, roles }
    const options = { roleId: role.id, repoRulesMd }
    const preview = compileRole(effective, { ...options, resolveSecrets: false })
    writeConfigSnapshot(snapshotsDir, preview)
    const run = board.runs.start({ task_id: task.id, role_id: role.id, node_id: this.options.nodeId ?? 'local',
      driver_type: role.runtime.driver, cli_preset: role.runtime.cli_preset ?? null, compiled_config_hash: preview.compiledConfigHash })
    const event = (event_type: string, payload: unknown) => board.events.append({ task_id: task.id,
      run_id: run.id, event_type, payload_json: JSON.stringify(payload) })
    const abort = new AbortController()
    const active = AbortSignal.any(signal ? [abort.signal, signal] : [abort.signal])
    const limits = role.permissions.limits
    const timeoutMs = limits.timeout_sec * 1000
    const deadline = Date.now() + timeoutMs
    const remaining = () => Math.max(1, deadline - Date.now())
    const timer = setTimeout(() => abort.abort(new Error('Exceeded timeout_sec')), timeoutMs)
    let driver: Driver | undefined, owned: Mcp | undefined, token: string | undefined
    const closeOnAbort = () => { void driver?.close() }
    active.addEventListener('abort', closeOnAbort, { once: true })
    let mcp = this.options.blackboardMcp
    let cost = 0, turns = 0
    let warnedMissingCost = false
    let status: 'failed' | 'aborted' | 'succeeded' = 'failed'
    let errorSummary: string | undefined
    try {
      mcp ??= owned = await startBlackboardMcpServer(board)
      token = mcp.issueToken({ taskId: task.id, runId: run.id, roleId: role.id })
      const compiled = compileRole(effective, { ...options, resolveSecrets: true, secretProvider,
        builtinBlackboard: { url: mcp.url, token } })
      const servers = compiled.runtime!.mcpServers
      for (const binding of bindings) {
        const server = servers[binding.id]
        if (server && (server.tool_filter?.allow !== undefined || server.tool_filter?.deny?.length)) {
          if (binding.id === builtin || binding.required !== false) throw new Error('Cannot enforce tool_filter: ' + binding.id)
          delete servers[binding.id]
          warnings.push(binding.id + ': cannot enforce tool_filter')
        }
      }
      for (const message of [...warnings, ...compiled.warnings]) event('mcp_warning', { message })
      if (role.workspace.isolation !== 'readonly') materializeWorkspaceFiles(cwd, compiled.snapshot.workspaceFiles)
      const artifacts = ArtifactKindSchema.options.flatMap(kind => {
        const row = board.artifacts.getLatestByKind(task.id, kind)
        return row ? [{ id: row.id, kind, title: row.title, version: row.version }] : []
      })
      const prompt = [compiled.snapshot.systemPrompt, JSON.stringify({ goal: task.goal_md, stage: stage.id,
        isolation: role.workspace.isolation, artifacts, decision_note: note }), stage.prompt_template].filter(Boolean).join('\n\n')
      const update = (item: Update) => {
        active.throwIfAborted()
        event('driver_update', item)
        if (item.sessionUpdate === 'tool_call' && ++turns > limits.max_turns) abort.abort(new Error('Exceeded max_turns'))
        if (item.sessionUpdate === 'usage_update') {
          const usage = z.object({ cost_usd: z.number().nonnegative().optional(),
            cost: z.object({ amount: z.number().nonnegative(), currency: z.literal('USD') }).optional() }).parse(item)
          const delta = this.options.estimateCost?.(item) ?? usage.cost_usd ?? usage.cost?.amount
          if (delta !== undefined) cost += z.number().nonnegative().parse(delta)
          else if (!warnedMissingCost) {
            event('cost_warning', { message: 'Usage update has no USD cost or estimator' })
            warnedMissingCost = true
          }
          if (cost > limits.max_cost_usd) abort.abort(new Error('Exceeded max_cost_usd'))
        }
      }
      active.throwIfAborted()
      if (acp) {
        driver = this.options.driverFactory?.(role) ?? new AcpSessionDriver(role.runtime.cli_preset!)
        await driver.start({ timeoutMs: remaining() })
        active.throwIfAborted()
        const session = await driver.createSession({ cwd, mcpServers: servers, timeoutMs: remaining() })
        board.runs.update(run.id, { external_session_id: session })
        await driver.prompt(prompt, { timeoutMs: remaining(), signal: active, onUpdate: update,
          onPermission: request => this.approvalGate.permission(role, task.id, run.id, request, active) })
      } else if (role.runtime.driver === 'pty_fallback') {
        const command = z.string().min(1).parse(role.runtime.cli_preset)
        board.runs.update(run.id, { external_session_id: run.id })
        let stdout = ''
        const lineUpdate = (line: string) => {
          if (!line.trimStart().startsWith('{')) return
          const parsed = z.string().transform((value, ctx): unknown => {
            try { return JSON.parse(value) }
            catch (error) {
              if (!(error instanceof SyntaxError)) throw error
              ctx.addIssue({ code: 'custom', message: 'Invalid JSON output' })
              return z.NEVER
            }
          }).pipe(z.looseObject({ sessionUpdate: z.string() })).safeParse(line)
          if (parsed.success) update(parsed.data)
        }
        const result = await new PtyFallbackDriver().run({ command, cwd, stdin: prompt, timeoutMs, signal: active,
          env: { HITCH_MCP_SERVERS: JSON.stringify(servers) }, onOutput: output => {
            event('driver_output', output)
            if (output.stream !== 'stdout') return
            const lines = (stdout + output.chunk).split('\n')
            stdout = lines.pop()!
            for (const line of lines) lineUpdate(line)
          } })
        if (stdout) lineUpdate(stdout)
        if (result.timedOut) abort.abort(new Error('Exceeded timeout_sec'))
        if (!result.ok) throw new Error('PTY failed: ' + result.exitCode)
      } else throw new Error('Unsupported specialist driver: ' + role.runtime.driver)
      active.throwIfAborted()
      const latest = this.events(task.id).findLast(e => e.run_id === run.id && e.event_type === 'stage_signal')
      if (!latest) throw new Error('Run ended without stage_signal')
      const outcome = signalData.parse(JSON.parse(latest.payload_json))
      if (stage.verify_after && outcome.outcome === 'ready_for_next') {
        mcp.revokeToken(token)
        token = undefined
        await driver?.close()
        driver = undefined
        active.throwIfAborted()
        const result = await this.worktrees.runVerify(cwd, { timeoutMs: remaining() })
        active.throwIfAborted()
        board.artifacts.write({ task_id: task.id, run_id: run.id, created_by_role: role.id,
          kind: 'test_log', title: 'verify', content_md: result.output })
        if (!result.ok) throw new Error('Worktree verification failed')
      }
      active.throwIfAborted()
      status = 'succeeded'
      return outcome
    } catch (error) {
      // The driver's request timer can fire just before the shared Run timer.
      if (error instanceof Error && /^(initialize|session\/new|session\/prompt) timed out$/.test(error.message))
        abort.abort(new Error('Exceeded timeout_sec'))
      const cause: unknown = active.aborted ? active.reason : error
      status = active.aborted ? 'aborted' : 'failed'
      errorSummary = cause instanceof Error ? cause.message : String(cause)
      throw cause
    } finally {
      clearTimeout(timer)
      active.removeEventListener('abort', closeOnAbort)
      abort.abort()
      try {
        if (token) mcp!.revokeToken(token)
      } finally {
        try { await driver?.close() }
        finally {
          try { await owned?.close() }
          finally { board.runs.finish(run.id, { status, cost_usd: cost, error_summary: errorSummary }) }
        }
      }
    }
  }
}

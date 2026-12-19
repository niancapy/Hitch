import type { AgentTool } from '@earendil-works/pi-agent-core'
import type { Blackboard } from '@hitch/core-blackboard'
import { evaluatePermission } from '@hitch/core-drivers'
import { ArtifactKindSchema, BoardCardSchema, BoardStatusSchema, TaskStatusSchema, type Role } from '@hitch/shared'
import { z } from 'zod'
import type { MainToolApprovalHandler, SquadApprovalController, SquadDispatcher } from './contracts.js'
import type { MemoryStore } from './memory.js'

export interface MainAgentToolsOptions {
  repoRoot?: string
  role: Role
  memory: MemoryStore
  board?: Blackboard
  dispatcher?: SquadDispatcher
  approvalController?: SquadApprovalController
  toolApprovalHandler?: MainToolApprovalHandler
}

async function waitForApproval<T>(request: () => Promise<T>, signal: AbortSignal) {
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try {
    return await Promise.race([cancelled, request()])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

export function createMainAgentTools(options: MainAgentToolsOptions) {
  const { role, memory, approvalController, dispatcher, toolApprovalHandler } = options
  function board() {
    if (!options.board) throw new Error('Blackboard is required')
    return options.board
  }
  function tool<S extends z.ZodObject>(name: string, action: string, description: string, schema: S,
    run: (input: z.output<S>) => unknown): AgentTool<object, unknown> & { schema: z.ZodObject; action: string } {
    return { name, label: name, description, parameters: z.toJSONSchema(schema), schema, action,
      async execute(_id, args, signal) {
        signal?.throwIfAborted()
        const payload = schema.parse(args)
        if (evaluatePermission(role.permissions, action).decision !== 'auto_approve') {
          if (!toolApprovalHandler) throw new Error(action + ': approval handler is required')
          const request = () => toolApprovalHandler.requestApproval({ actionSummary: action, payload })
          const decision = signal ? await waitForApproval(request, signal) : await request()
          if (decision.status !== 'approved') throw new Error([action, decision.status, decision.decisionNote].filter(Boolean).join(': '))
          signal?.throwIfAborted()
        }
        const details = await run(payload)
        return { content: [{ type: 'text', text: typeof details === 'string' ? details : JSON.stringify(details) }], details }
      },
    }
  }
  const id = z.string().min(1)
  const path = z.strictObject({ path: id })
  return [
    tool('memory_read', 'memory:read', 'Read a memory file', path, p => memory.read(p.path)),
    tool('memory_write', 'memory:write', 'Replace a memory file', path.extend({ content: z.string() }), p => memory.write(p.path, p.content)),
    tool('memory_list', 'memory:list', 'List paths starting with prefix', z.strictObject({ prefix: id.optional() }), p => memory.list(p.prefix)),
    tool('memory_search', 'memory:search', 'Search memory by keywords', z.strictObject({ query: id, limit: z.int().positive().optional() }),
      p => memory.search(p.query, { limit: p.limit })),
    tool('squad_list_tasks', 'squad:status', 'List tasks by status', z.strictObject({ status: TaskStatusSchema.optional() }),
      p => board().tasks.list().filter(task => !p.status || task.status === p.status)),
    tool('squad_list_board', 'squad:status',
      'List board cards by status and absolute project path. Each note summarizes progress or review feedback. Linked task_id identifies the task for squad_get_task.',
      z.strictObject({ status: BoardStatusSchema.optional(), project: BoardCardSchema.shape.repo_path.optional() }),
      ({ status, project }) => {
        const { kanban } = board()
        const names = new Map(kanban.bots().map(bot => [bot.id, bot.name]))
        return kanban.cards()
          .filter(card => (!status || card.status === status) && (!project || card.repo_path === project))
          .map(({ id, title, goal_md, repo_path, status, bot_id, task_id, note }) => ({
            id, title, goal_md, repo_path, status, bot_id, bot_name: bot_id ? names.get(bot_id) ?? null : null, task_id, note,
          }))
      }),
    tool('squad_get_task', 'squad:status', 'Read task, runs and latest artifact index', z.strictObject({ taskId: id }), ({ taskId }) => {
      const db = board()
      const task = db.tasks.getById(taskId)
      if (!task) throw new Error('Unknown task: ' + taskId)
      const artifacts = ArtifactKindSchema.options.flatMap(kind => {
        const latest = db.artifacts.getLatestByKind(taskId, kind)
        return latest ? [{ id: latest.id, kind, version: latest.version, title: latest.title }] : []
      })
      return { task, runs: db.runs.listByTask(taskId), artifacts }
    }),
    tool('squad_read_artifact', 'squad:read_artifact', 'Read an artifact', z.strictObject({ artifactId: id }), p => {
      const artifact = board().artifacts.getById(p.artifactId)
      if (!artifact) throw new Error('Unknown artifact: ' + p.artifactId)
      return artifact
    }),
    tool('squad_dispatch_playbook', 'squad:dispatch_playbook', 'Dispatch a playbook',
      z.strictObject({ playbookId: id, title: id, goalMd: id }), p => {
        if (!dispatcher) throw new Error('Squad dispatcher is required')
      return dispatcher.dispatchPlaybook({ ...p, cwd: options.repoRoot })
      }),
    tool('squad_list_approvals', 'squad:list_approvals', 'List pending approvals', z.strictObject({}),
      () => approvalController ? approvalController.listPending() : board().approvals.listPending()),
    tool('squad_decide_approval', 'squad:decide_approval', 'Record an approval decision',
      z.strictObject({ approvalId: id, decision: z.enum(['approved', 'rejected']), decisionNote: z.string().optional() }),
      ({ approvalId, decision, decisionNote }) => approvalController
        ? approvalController.decide(approvalId, { status: decision, decisionNote, decidedVia: 'main-agent' })
        : board().approvals.decide(approvalId, { status: decision, decision_note: decisionNote, decided_via: 'main-agent' })),
  ]
}

import type { Blackboard } from '@hitch/core-blackboard'
import type { Vault } from '@hitch/core-assets'
import { validatePlaybook, type Playbook } from '@hitch/core-orchestrator'
import type { BoardCard, BoardCardInput, BoardData, Bot, BotInput, Task } from '@hitch/shared'
import { z } from 'zod'
import { HttpError } from './http.js'
import type { TaskScheduler } from './scheduler.js'

export const cardAction = z.strictObject({
  version: z.int().positive(),
  action: z.enum(['backlog', 'todo', 'review', 'approve', 'reject']),
  bot_id: z.string().min(1).nullable().optional(),
  note: z.string().trim().min(1).optional(),
})

interface BoardOptions {
  board: Blackboard
  vault: Vault
  scheduler: TaskScheduler
  signal: AbortSignal
  schedule(taskId: string, book: Playbook, card: BoardCard): void
  canReview(): boolean
  review(card: BoardCard, signal: AbortSignal): Promise<{ status: 'done' | 'changes_requested'; note: string }>
  diagnostic(error: unknown): string
  notify(): void
}

export class TaskBoard {
  private repo
  private roles

  constructor(private options: BoardOptions) {
    this.repo = options.board.kanban
    this.roles = [...options.vault.roles.values()]
      .filter(role => role.kind === 'specialist' && role.workspace.isolation === 'git_worktree' &&
        (role.runtime.driver === 'acp' || role.runtime.driver === 'pty_fallback'))
      .map(({ id, name }) => ({ id, name }))
  }

  data(): BoardData {
    return { bots: this.repo.bots(), cards: this.repo.cards(), roles: this.roles, review_available: this.options.canReview() }
  }

  saveBot(input: BotInput, previous?: { id: string; version: number }) {
    if (!this.roles.some(role => role.id === input.role_id)) throw new HttpError(400, '请选择使用独立工作树的施工角色')
    const saved = this.repo.transaction(() => {
      if (previous && !this.repo.bot(previous.id)) throw new HttpError(404, 'Bot 不存在')
      const bot = previous ? this.repo.updateBot(previous.id, previous.version, input) : this.repo.createBot(input)
      if (!bot) throw new HttpError(409, 'Bot 已更新，请刷新后重试')
      this.options.board.events.append({ event_type: 'bot_changed', payload_json: JSON.stringify({ bot_id: bot.id }) })
      return bot
    })
    this.dispatch()
    return saved
  }

  private checkBinding(id: string | null, path: string) {
    if (id && !this.repo.bot(id)?.projects.includes(path)) throw new HttpError(400, '该 Bot 未绑定此项目')
  }

  private record(card: BoardCard) {
    this.options.board.events.append({ event_type: 'board_changed', task_id: card.task_id,
      payload_json: JSON.stringify({ card_id: card.id, status: card.status, bot_id: card.bot_id, note: card.note }) })
    return card
  }

  private update(card: BoardCard, patch: Parameters<Blackboard['kanban']['updateCard']>[2]) {
    return this.repo.transaction(() => {
      const saved = this.repo.updateCard(card.id, card.version, patch)
      if (!saved) throw new HttpError(409, '卡片已更新，请刷新后重试')
      return this.record(saved)
    })
  }

  create(input: BoardCardInput) {
    const card = this.repo.transaction(() => {
      this.checkBinding(input.bot_id, input.repo_path)
      return this.record(this.repo.createCard(input))
    })
    this.dispatch()
    return this.repo.card(card.id)!
  }

  move(id: string, input: z.output<typeof cardAction>) {
    const { action, version, note, bot_id } = input
    const card = this.repo.card(id)
    if (!card) throw new HttpError(404, '卡片不存在')
    if (version !== card.version) throw new HttpError(409, '卡片已更新，请刷新后重试')
    if (action === 'backlog' || action === 'todo') {
      if (card.status === action || !['backlog', 'todo', 'changes_requested', 'blocked'].includes(card.status))
        throw new HttpError(409, '当前状态不能重新排期')
      const assigned = bot_id === undefined ? card.bot_id : bot_id
      if (action === 'todo' || bot_id !== undefined) this.checkBinding(assigned, card.repo_path)
      this.update(card, { status: action, bot_id: assigned })
      this.dispatch()
      return this.repo.card(id)!
    }
    if (card.status !== 'in_review') throw new HttpError(409, '只能审核待审核的卡片')
    if (action === 'review') return this.startReview(card)
    if (action === 'reject' && !note) throw new HttpError(400, '请填写退回原因')
    const result = this.update(card, { status: action === 'approve' ? 'done' : 'changes_requested',
      note: note ?? '人工验收通过' })
    this.options.notify()
    return result
  }

  private playbook(card: BoardCard, bot: Bot) {
    return validatePlaybook({ id: 'board-' + card.id, name: bot.name, initial_stage: 'implement',
      stages: [{ kind: 'role', id: 'implement', role_id: bot.role_id, transitions: { ready_for_next: 'completed' },
        prompt_template: [bot.instructions, card.note && '上一轮反馈：' + card.note,
          '完成验证后请记录施工产物，并调用 blackboard_signal_stage 报告真实结果和摘要，等待审核。']
          .filter(Boolean).join('\n') }] })
  }

  checkAssignment(card: BoardCard, book: Playbook) {
    const bot = this.repo.bot(card.bot_id!)!
    const stage = book.stages[0]!
    if (!bot.enabled || !bot.projects.includes(card.repo_path) || stage.kind !== 'role' || bot.role_id !== stage.role_id)
      throw new Error('Bot 已暂停或项目绑定、施工角色已变更，请重新排期')
  }

  // Claim and create (or resume) the task in one transaction, before starting a process.
  private dispatch() {
    if (this.options.signal.aborted) return
    const { active, maxConcurrent } = this.options.scheduler.getStats()
    const claims = this.repo.transaction(() => {
      const cards = this.repo.cards()
      const busy = new Set(cards.filter(card => card.status === 'in_progress').map(card => card.bot_id))
      const bots = this.repo.bots().filter(bot => bot.enabled)
      const jobs = []
      for (const card of cards) {
        if (jobs.length + active >= maxConcurrent) break
        if (card.status !== 'todo') continue
        const bot = bots.find(candidate => (!card.bot_id || candidate.id === card.bot_id) &&
          !busy.has(candidate.id) && candidate.projects.includes(card.repo_path))
        if (!bot) continue
        if (!this.roles.some(role => role.id === bot.role_id)) {
          this.update(card, { status: 'blocked', note: '施工角色不可用，请重新配置 Bot' })
          continue
        }
        const book = this.playbook(card, bot)
        const tasks = this.options.board.tasks
        const task = card.task_id
          ? tasks.update(card.task_id, { current_stage: book.initial_stage, status: 'queued', assigned_role_id: null })
          : tasks.create({ title: card.title, goal_md: card.goal_md, repo_path: card.repo_path, created_by: 'bot:' + bot.id,
            current_stage: book.initial_stage, playbook_id: book.id })
        const claimed = this.update(card, { status: 'in_progress', task_id: task.id, bot_id: bot.id })
        jobs.push({ task, book, claimed })
        busy.add(bot.id)
      }
      return jobs
    })
    for (const { task, book, claimed } of claims) this.options.schedule(task.id, book, claimed)
    this.options.notify()
  }

  recover(cards: BoardCard[]) {
    for (const card of cards) {
      if (card.status === 'reviewing') {
        this.update(card, { status: 'in_review', note: '服务重启中断了审核，请重新审核' })
      } else if (card.status === 'in_progress') {
        const task = this.options.board.tasks.getById(card.task_id!)!
        if (task.status === 'queued') this.update(card, { status: 'todo' })
        else this.finish(card, task)
      }
    }
    this.dispatch()
  }

  finished(card?: BoardCard, error?: unknown) {
    if (this.options.signal.aborted) return
    if (card) this.finish(card, this.options.board.tasks.getById(card.task_id!)!, error)
    this.dispatch()
  }

  private finish(card: BoardCard, task: Task, error?: unknown) {
    const { board, diagnostic } = this.options
    const run = board.runs.listByTask(task.id).at(-1)
    const summary = run && board.events.stageSummary(run.id)
    if (task.status !== 'completed') {
      const reason = error ?? run?.error_summary ?? summary ?? '施工中断，请检查运行记录后重试'
      this.update(card, { status: 'blocked', note: diagnostic(reason) })
      return
    }
    const submitted = this.update(card, { status: 'in_review', note: summary ?? '施工已完成，等待审核' })
    const bot = this.repo.bot(card.bot_id!)!
    if (bot.auto_review && bot.projects.includes(card.repo_path) && this.options.canReview()) this.startReview(submitted)
  }

  private startReview(card: BoardCard) {
    if (!this.options.canReview()) throw new HttpError(503, '请先配置主 Agent')
    const reviewing = this.update(card, { status: 'reviewing' })
    const job = this.options.scheduler.enqueue('review-' + card.id, signal => this.options.review(reviewing, signal))
    void job.promise.then(
      result => this.update(reviewing, { status: result.status, note: '主 Agent：' + result.note }),
      error => this.update(reviewing, { status: 'in_review', note: '审核失败：' + this.options.diagnostic(error) }),
    ).finally(() => this.dispatch()).catch(error => console.error('Board review:', this.options.diagnostic(error)))
    this.options.notify()
    return reviewing
  }
}

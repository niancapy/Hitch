import { accessSync, constants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { Blackboard } from '@hitch/core-blackboard'
import { isAcpSessionUpdate, PromptDeliveryModeSchema, type ChatSession, type MainAgentRuntime,
  type PromptDeliveryMode, type SessionAttentionState } from '@hitch/shared'
import { MainAgent, type MainAgentOptions } from './main-agent.js'
import type { MainToolApprovalHandler } from './contracts.js'

interface Options extends MainAgentOptions {
  board: Blackboard
  repoRoot: string
  maxActiveSessions?: number
  idleTimeoutMs?: number
  notify?(): void
  terminalFor?(session: ChatSession, changed: (state: SessionAttentionState) => void): MainAgentOptions['terminal']
  approval?(sessionId: string, input: Parameters<MainToolApprovalHandler['requestApproval']>[0], signal: AbortSignal): ReturnType<MainToolApprovalHandler['requestApproval']>
}
type Turn = { controller: AbortController; interrupt(): void; completion: Promise<unknown>; approvals: number }
type Resident = { agent: MainAgent; timer?: NodeJS.Timeout }
const text = z.string().regex(/\S/)

export class MainAgentSessionManager {
  private repo
  private residents = new Map<string, Resident>()
  private turns = new Map<string, Turn>()
  private viewers = new Map<string, number>()
  private closed = false
  private promoting = new Set<string>()
  private limit
  constructor(private options: Options) {
    this.repo = options.board.chatSessions
    this.limit = z.int().positive().parse(options.maxActiveSessions ?? 4)
    this.repo.resetActive()
  }
  createSession({ id, title, roleId = 'main', driver, cliPreset, cwd = this.options.repoRoot }: {
    id?: string; title?: string; roleId?: string; driver?: 'acp' | 'pi'; cliPreset?: string; cwd?: string
  } = {}) {
    const role = this.options.vault.roles.get(roleId)
    if (!role) throw new Error('Unknown role')
    if (!isAbsolute(cwd) || !statSync(cwd).isDirectory()) throw new Error('Invalid cwd')
    accessSync(cwd, constants.R_OK | constants.X_OK)
    const runtime = roleId === 'main' ? this.options.runtime : undefined
    const engine = driver ?? (cliPreset ? 'acp' : runtime?.driver ?? role.runtime.driver)
    const preset = cliPreset ?? (runtime?.driver === 'acp' ? runtime.cliPreset : role.runtime.cli_preset)
    if (engine === 'pty_fallback' || (engine === 'acp' && !preset) || (engine === 'pi' && cliPreset)) throw new Error('Invalid engine')
    return this.repo.create({ ...(id && { id }), title: title ?? role.name, role_id: roleId, cwd,
      driver: engine, cli_preset: engine === 'acp' ? preset : null })
  }
  private session(id: string) {
    const session = this.repo.getById(id)
    if (!session) throw new Error('Unknown session')
    return session
  }
  private emit(sessionId: string, event: string, payload: object) {
    this.options.board.events.append({ event_type: 'chat_session_' + event, payload_json: JSON.stringify({ sessionId, ...payload }) })
    this.options.notify?.()
  }
  private attention(id: string, attention_state: SessionAttentionState) {
    const { unread_count } = this.session(id)
    const session = this.repo.update(id, { attention_state, unread_count: unread_count + Number(attention_state === 'done') })
    this.emit(id, 'attention_changed', { attention_state, unread_count: session.unread_count })
  }
  markRead(id: string) {
    const session = this.repo.markRead(id)
    this.emit(id, 'attention_changed', { attention_state: session.attention_state, unread_count: 0 })
    return session
  }
  setActiveViewers(id: string, count: number) {
    if (count) { this.viewers.set(id, count); this.markRead(id) } else this.viewers.delete(id)
  }
  private async approve(id: string, input: Parameters<MainToolApprovalHandler['requestApproval']>[0]) {
    const turn = this.turns.get(id)!
    const signal = turn.controller.signal
    signal.throwIfAborted()
    if (++turn.approvals === 1) this.attention(id, 'blocked')
    try {
      if (this.options.approval) return await this.options.approval(id, input, signal)
      return await this.options.toolApprovalHandler!.requestApproval(input)
    } finally {
      if (--turn.approvals === 0 && this.turns.get(id) === turn && !signal.aborted) this.attention(id, 'working')
    }
  }
  private makeAgent(session: ChatSession) {
    const { id, role_id: roleId, cwd, external_session_id: sessionId, model_id: modelId, mode_id: modeId } = session
    const history = this.repo.listMessages(id, { limit: 11 }).slice(0, -1).map(message => `${message.role}: ${message.content_md}`).join('\n')
    const selected = this.options.runtime
    const runtime: MainAgentRuntime = session.driver === 'pi' ? selected?.driver === 'pi' ? selected : { driver: 'pi', provider: this.options.provider }
      : selected?.driver === 'acp' && selected.cliPreset === session.cli_preset ? selected : { driver: 'acp', cliPreset: session.cli_preset! }
    const terminal = this.options.terminalFor?.(session, state => {
      if ((state === 'working' || state === 'blocked') && this.session(id).attention_state !== state) this.attention(id, state)
    })
    return new MainAgent({ ...this.options, terminal, roleId, runtime, repoRoot: cwd, resume: { sessionId, history, modeId, modelId },
      env: runtime.driver === 'pi' && runtime.provider ? {} : this.options.env,
      toolApprovalHandler: this.options.approval || this.options.toolApprovalHandler ? { requestApproval: input => this.approve(id, input) } : undefined })
  }
  private async release(id: string) {
    const resident = this.residents.get(id)
    if (!resident) return
    this.residents.delete(id)
    clearTimeout(resident.timer)
    await resident.agent.close()
  }
  private queueChanged(id: string) { this.emit(id, 'queue_updated', { queued_count: this.repo.queue(id).length }) }
  clearQueue(id: string, promptId?: string) { this.repo.clearQueue(id, promptId); this.queueChanged(id) }
  cancel(id: string, clearQueue = false) {
    if (clearQueue) this.clearQueue(id)
    this.turns.get(id)?.interrupt()
  }
  isRunning(id?: string) { return id ? this.turns.has(id) : this.turns.size > 0 }
  async submitPrompt(id: string, input: string, { mode = 'queue' }: { mode?: PromptDeliveryMode } = {}) {
    const session = this.session(id)
    if (this.closed || session.archived) throw new Error('Session closed')
    text.parse(input)
    PromptDeliveryModeSchema.parse(mode)
    const active = this.turns.get(id)
    if (active || this.turns.size >= this.limit || this.repo.queue(id).length) {
      const position = this.repo.enqueuePrompt(id, input, mode === 'steer')
      this.queueChanged(id)
      if (mode === 'steer') active?.interrupt()
      this.drain()
      return { status: 'queued' as const, position }
    }
    return this.run(session, input)
  }
  private drain() {
    if (this.closed || this.turns.size >= this.limit) return
    for (const session of this.repo.list()) {
      if (this.turns.has(session.id) || session.queued_prompts_json === '[]') continue
      const item = this.repo.shiftQueuedPrompt(session.id)!
      this.queueChanged(session.id)
      void this.run(session, item.text).catch(() => this.emit(session.id, 'error', { message: 'Queued prompt failed' }))
      if (this.turns.size >= this.limit) break
    }
  }
  private run(session: ChatSession, input: string) {
    const { id } = session
    const controller = new AbortController()
    const { signal } = controller
    let partial = ''
    const blocks: object[] = []
    const save = (content_md: string, interrupted: boolean) => this.repo.appendMessage({ session_id: id, role: 'assistant',
      content_md, blocks_json: JSON.stringify({ interrupted, updates: blocks }) })
    const interrupt = () => {
      if (signal.aborted) return
      save(partial, true)
      controller.abort()
    }
    this.repo.appendMessage({ session_id: id, role: 'user', content_md: input })
    this.attention(id, 'working')
    const completion = Promise.resolve().then(async () => {
      signal.throwIfAborted()
      if (!this.residents.has(id) && this.residents.size >= this.limit) {
        const idle = [...this.residents.keys()].find(key => !this.turns.has(key))!
        await this.release(idle)
        signal.throwIfAborted()
      }
      const resident = this.residents.get(id) ?? { agent: this.makeAgent(session) }
      clearTimeout(resident.timer)
      this.residents.set(id, resident)
      const result = await resident.agent.prompt(input, { signal, onTextDelta: delta => {
        if (signal.aborted) return
        partial += delta
        this.emit(id, 'message_chunk', { text: delta })
      }, onUpdate: update => {
        if (signal.aborted || update.sessionUpdate === 'agent_message_chunk') return
        blocks.push(update)
        if (isAcpSessionUpdate(update, 'agent_thought_chunk')) this.emit(id, 'thought_chunk', { update })
        if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') this.emit(id, 'tool_call', { update })
      }, onToolUpdate: event => {
        const update = { sessionUpdate: 'tool_call', title: event.toolName, toolCallId: event.toolCallId, status: event.type }
        blocks.push(update); this.emit(id, 'tool_call', { update })
      } })
      signal.throwIfAborted()
      save(result.text, false)
      return result
    }).catch((error: unknown) => {
      if (signal.aborted) return { text: partial, interrupted: true }
      throw error
    }).finally(() => {
      this.turns.delete(id)
      const resident = this.residents.get(id)
      if (resident) {
        const state = resident.agent.getSessionState()
        if (state.sessionId) this.repo.update(id, { external_session_id: state.sessionId,
          model_id: state.models?.currentModelId ?? session.model_id, mode_id: state.modes?.currentModeId ?? session.mode_id })
        resident.timer = setTimeout(() => { void this.release(id).catch(() => this.emit(id, 'error', { message: 'Idle close failed' })) },
          this.options.idleTimeoutMs ?? 900000).unref()
      }
      this.attention(id, signal.aborted || this.viewers.has(id) ? 'idle' : 'done')
      this.drain()
    })
    this.turns.set(id, { controller, interrupt, completion, approvals: 0 })
    return completion
  }
  state(id: string) { return this.residents.get(id)?.agent.getSessionState() }
  attachCommand(id: string) { return this.isRunning(id) ? this.residents.get(id)?.agent.getAttachCommand() : undefined }
  async configure(id: string, changes: { modelId?: string; modeId?: string }) {
    const session = this.session(id)
    if (session.driver !== 'acp' || this.isRunning(id)) throw new Error('Session cannot be configured now')
    await this.residents.get(id)?.agent.configure(changes)
    return this.repo.update(id, { model_id: changes.modelId ?? session.model_id, mode_id: changes.modeId ?? session.mode_id })
  }
  async remove(id: string) {
    if (this.promoting.has(id)) throw new Error('Promotion pending')
    this.cancel(id, true)
    await this.turns.get(id)?.completion
    await this.release(id)
    this.viewers.delete(id)
    this.repo.delete(id)
  }
  async promoteSessionToTask(id: string, { playbookId, title, goalOverride, roleId }: {
    playbookId?: string; title?: string; goalOverride?: string; roleId?: string
  } = {}) {
    const session = this.session(id)
    const dispatcher = this.options.dispatcher
    if (session.promoted_task_id) return { taskId: session.promoted_task_id }
    if (!dispatcher || this.promoting.has(id)) throw new Error('Dispatcher not available')
    this.promoting.add(id)
    try {
      const history = this.repo.listMessages(id, { limit: 10 }).map(item => `${item.role}: ${item.content_md}`).join('\n')
      const goal = { cwd: session.cwd, title: title ?? session.title, goalMd: `${goalOverride ?? session.title}\n\nhand_off (${id}, ${session.cwd}):\n${history}` }
      const target = roleId ?? session.role_id
      const result = !playbookId && target !== 'main' && dispatcher.dispatchRole
        ? await dispatcher.dispatchRole({ ...goal, roleId: target })
        : await dispatcher.dispatchPlaybook({ ...goal, playbookId: playbookId ?? 'quick-review' })
      this.repo.update(id, { promoted_task_id: result.taskId })
      return { taskId: result.taskId }
    } finally { this.promoting.delete(id) }
  }
  async close() {
    this.closed = true
    for (const turn of this.turns.values()) turn.interrupt()
    await Promise.allSettled([...this.turns.values()].map(turn => turn.completion))
    await Promise.all([...this.residents.keys()].map(id => this.release(id)))
  }
}

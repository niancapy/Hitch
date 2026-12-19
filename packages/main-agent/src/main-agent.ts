import { Agent, type AgentMessage, type AgentOptions, type AgentEvent } from '@earendil-works/pi-agent-core'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import type { Api, Model } from '@earendil-works/pi-ai'
import { compileRole, createEnvSecretProvider, type SecretProvider, type Vault } from '@hitch/core-assets'
import { AcpSessionDriver, CliFallbackSessionDriver, detectAcpPresets, evaluatePermission, resolveAcpPreset, type MainAgentSessionDriver } from '@hitch/core-drivers'
import { MainAgentRuntimeSchema, type AcpSessionUpdate, type MainAgentRuntime, type MainAgentRuntimeSummary, type Role, type ProviderConfig } from '@hitch/shared'
import { z } from 'zod'
import { resolve } from 'node:path'
import { resolveProviderModel } from './provider.js'
import { MemoryStore } from './memory.js'
import { startMainAgentMcpServer } from './main-mcp.js'
import { createMainAgentTools, type MainAgentToolsOptions } from './tools.js'

export interface MainAgentOptions extends Omit<MainAgentToolsOptions, 'role' | 'memory'> {
  vault: Vault
  vaultDir: string
  roleId?: string
  /** Isolated board review with only the selected model and supplied evidence. */
  reviewOnly?: boolean
  resume?: { sessionId: string | null; history: string; modelId: string | null; modeId: string | null }
  model?: Model<Api>
  provider?: ProviderConfig
  runtime?: MainAgentRuntime
  env?: NodeJS.ProcessEnv
  terminal?(env: Record<string, string>): MainAgentSessionDriver & { getAttachCommand(): string }
  builtinBlackboard?: { url: string; token: string }
  driverFactory?(role: Role): Pick<AcpSessionDriver, 'start' | 'createSession' | 'prompt' | 'close'> &
    Partial<Pick<AcpSessionDriver, 'getSessionState' | 'setModel' | 'setMode' | 'loadSession' | 'getCapabilities'>>
  getApiKey?: AgentOptions['getApiKey']
  streamFn?: AgentOptions['streamFn']
  secretProvider?: SecretProvider
  memoryContextFiles?: string[]
}
export interface PromptOptions {
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
  onUpdate?: (update: AcpSessionUpdate) => void
  onToolUpdate?: (event: Extract<AgentEvent, { type: 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end' }>) => void
}
export class MainAgent {
  private agent?: Agent
  private driver?: ReturnType<NonNullable<MainAgentOptions['driverFactory']>> & { getAttachCommand?(): string }
  private driverCommand?: string
  private sessionReady = false
  private externalId?: string
  private controller?: AbortController
  private turnSignal?: AbortSignal
  private mainMcp?: Awaited<ReturnType<typeof startMainAgentMcpServer>>
  private closed = false
  private history: { role: 'assistant' | 'user'; content: string }[] = []
  private info!: MainAgentRuntimeSummary
  private compiled
  private role
  private mainTools?: MainAgentToolsOptions
  private board
  private redactedSecrets: string[] = []
  private factory?: () => NonNullable<MainAgent['driver']>
  constructor(private options: MainAgentOptions) {
    if (options.reviewOnly) {
      const { vault, vaultDir, repoRoot, runtime, model, provider, driverFactory, getApiKey, streamFn, secretProvider, env } = options
      options = { vault, vaultDir, repoRoot, runtime, model, provider, driverFactory, getApiKey, streamFn, secretProvider, env, reviewOnly: true }
      this.options = options
    }
    const { vault, roleId = 'main' } = options
    const base = vault.roles.get(roleId)
    if (!base) throw new Error('Unknown role: ' + roleId)
    const runtime = MainAgentRuntimeSchema.parse(options.runtime ?? (base.runtime.driver === 'acp'
      ? { driver: 'acp', cliPreset: base.runtime.cli_preset } : { driver: base.runtime.driver, provider: options.provider }))
    const modelProfile = runtime.modelProfile ?? base.runtime.model_profile
    this.role = { ...base, runtime: { ...base.runtime, driver: runtime.driver, model_profile: modelProfile } }
    if (options.reviewOnly) {
      this.role.mcps = []
      this.role.skills = []
    }
    if (runtime.driver === 'acp') {
      this.role.runtime.cli_preset = runtime.cliPreset
      this.role.mcps = this.role.mcps.filter(binding => {
        const server = Object.hasOwn(vault.registry.servers, binding.id) ? vault.registry.servers[binding.id] : undefined
        if (!server) throw new Error('Unknown MCP: ' + binding.id)
        return server.acp_passthrough && [server.tool_filter, binding.tool_filter_override].every(f => !f?.allow && !f?.deny?.length)
      })
      if (base.kind === 'specialist' && !options.builtinBlackboard) {
        this.role.mcps = this.role.mcps.map(binding => binding.id === '_hitch_blackboard' ? { ...binding, required: false } : binding)
      }
      const customProviders = vault.acps?.providers
      const detected = !options.terminal && !options.driverFactory && runtime.command === undefined
        ? detectAcpPresets(options.env, { customProviders }).find(item => item.preset === runtime.cliPreset) : undefined
      const preset = runtime.cliPreset
      if (options.terminal) {
        this.factory = () => options.terminal!(this.compiled.runtime!.resolvedEnv)
      } else if (detected?.mode === 'cli_fallback') {
        this.driverCommand = detected.command
        this.factory = () => new CliFallbackSessionDriver({ command: detected.command, args: runtime.args ?? detected.args,
          env: this.compiled.runtime!.resolvedEnv }, {}, options.env)
      } else if (detected?.mode === 'unavailable') {
        this.factory = () => { throw Object.assign(new Error(`ENOENT: executable not found: ${detected.command}`), { code: 'ENOENT' }) }
      } else {
        const native = resolveAcpPreset(preset, { command: runtime.command ?? detected?.resolvedPath ?? undefined,
          args: runtime.args }, options.env, customProviders)
        this.driverCommand = native.command
        this.factory = () => options.driverFactory?.(this.role) ?? new AcpSessionDriver({ ...native, env: this.compiled.runtime!.resolvedEnv })
      }
      this.info = { driver: 'acp', cliPreset: preset, modelProfile,
        executionMode: options.terminal || detected?.mode === 'cli_fallback' ? 'cli_fallback' : 'acp' }
    }
    this.compiled = compileRole({ ...vault, roles: new Map(vault.roles).set(roleId, this.role) }, { roleId,
      resolveSecrets: runtime.driver === 'acp', builtinBlackboard: options.builtinBlackboard,
      secretProvider: options.secretProvider ?? createEnvSecretProvider(options.env) })
    this.board = options.board
    if (this.role.kind === 'main' && !options.reviewOnly)
      this.mainTools = { ...options, role: this.role, memory: new MemoryStore(options.vaultDir) }
    if (runtime.driver === 'acp') {
      const fields = vault.acps?.providers[runtime.cliPreset]?.env ?? {}
      this.redactedSecrets = Object.entries(this.compiled.runtime!.resolvedEnv)
        .filter(([key, value]) => value && (fields[key]?.includes('secret://') || /TOKEN|SECRET|API_?KEY|PASSWORD/i.test(key)))
        .map(([, value]) => value)
      return
    }
    const provider = runtime.provider && resolveProviderModel(runtime.provider, options.env, options.secretProvider)
    this.redactedSecrets = provider?.redactedSecrets ?? []
    const model = provider?.model ?? options.model
    if (!model) throw new Error('Pi requires a configured model')
    this.info = { driver: 'pi', modelProfile, provider: provider?.summary }
    this.agent = new Agent({ getApiKey: provider?.getApiKey ?? options.getApiKey, streamFn: options.streamFn ?? provider?.streamFn ?? streamSimple, toolExecution: 'sequential',
      async transformContext(messages, signal) { signal?.throwIfAborted(); return messages },
      initialState: { model, systemPrompt: this.context(), tools: this.mainTools ? createMainAgentTools(this.mainTools) : [] } })
  }
  private context() {
    return [this.compiled.snapshot.systemPrompt, ...this.compiled.snapshot.workspaceFiles.map(file => file.content),
      this.mainTools?.memory.loadContext(this.options.memoryContextFiles), this.options.resume?.history].filter(Boolean).join('\n\n')
  }
  async prompt(text: string, options: PromptOptions = {}): Promise<{ text: string; errorMessage?: string }> {
    if (this.closed) throw new Error('Main agent closed')
    options.signal?.throwIfAborted()
    if (this.controller) throw new Error('A prompt is already running')
    this.controller = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, this.controller.signal]) : this.controller.signal
    this.turnSignal = signal
    let pending = ''
    const publish = (delta: string) => {
      if (!options.onTextDelta) return
      const safe = this.redactText(pending + delta)
      let keep = 0
      for (const secret of this.sensitive()) {
        for (let size = Math.min(secret.length - 1, safe.length); size > keep; size--) {
          if (safe.endsWith(secret.slice(0, size))) { keep = size; break }
        }
      }
      pending = safe.slice(safe.length - keep)
      if (keep < safe.length) options.onTextDelta(safe.slice(0, safe.length - keep))
    }
    try {
      if (this.agent) return await this.piPrompt(this.agent, text, { ...options, onTextDelta: publish, signal })
      let driver = this.driver ??= this.factory!()
      this.board?.events.append({ event_type: 'main_agent_prompt', payload_json: JSON.stringify({ text }) })
      const first = !this.sessionReady
      let loaded = false
      if (first) {
        const cancelStart = () => { void driver.close() }
        signal.addEventListener('abort', cancelStart, { once: true })
        try {
          await driver.start()
          signal.throwIfAborted()
          const mcpServers = { ...this.compiled.runtime!.mcpServers }
          if (this.mainTools && this.info.driver === 'acp' && this.info.executionMode === 'acp') {
            if (Object.hasOwn(this.options.vault.registry.servers, '_hitch_main')) throw new Error('Reserved MCP: _hitch_main')
            const { url, token } = this.mainMcp = await startMainAgentMcpServer(this.mainTools, { getSignal: () => this.turnSignal })
            signal.throwIfAborted()
            mcpServers._hitch_main = { transport: 'streamable_http', scope: ['main'], acp_passthrough: true,
              url, headers: { Authorization: 'Bearer ' + token } }
          }
          const open = { cwd: resolve(this.options.repoRoot ?? resolve(this.options.vaultDir, '..')), mcpServers }
          const resume = this.options.resume
          if (resume?.sessionId && driver.getCapabilities?.().loadSession && driver.loadSession) {
            try {
              this.externalId = await driver.loadSession({ ...open, sessionId: resume.sessionId })
              loaded = true
            } catch (error) {
              signal.throwIfAborted()
              if (!(error instanceof Error)) throw error
              this.board?.events.append({ event_type: 'chat_session_restore_failed', payload_json: JSON.stringify({ role: this.role.id }) })
              await driver.close()
              signal.throwIfAborted()
              driver = this.driver = this.factory!()
              await driver.start()
              signal.throwIfAborted()
            }
          }
          if (!loaded) this.externalId = await driver.createSession(open)
          if (resume?.modelId && resume.modelId !== driver.getSessionState?.().models?.currentModelId) await driver.setModel?.(resume.modelId)
          if (resume?.modeId && resume.modeId !== driver.getSessionState?.().modes?.currentModeId) await driver.setMode?.(resume.modeId)
          this.sessionReady = true
        } finally { signal.removeEventListener('abort', cancelStart) }
      }
      let reply = ''
      // Each CLI fallback invocation starts a new process with no session history.
      const input = !this.options.terminal && this.info.driver === 'acp' && this.info.executionMode === 'cli_fallback'
        ? [this.context(), ...this.history.map(turn => `${turn.role}: ${turn.content}`), text].join('\n\n')
        : first && !loaded ? this.context() + '\n\n' + text : text
      const turn = await driver.prompt(input, { signal,
        timeoutMs: this.role.permissions.limits.timeout_sec * 1000,
        onUpdate: update => {
          if (options.onUpdate) options.onUpdate(JSON.parse(JSON.stringify(update, (key, value: unknown) =>
            typeof value === 'string' && key !== 'sessionUpdate' && key !== 'type' ? this.redactText(value) : value)))
          if (update.sessionUpdate !== 'agent_message_chunk') return
          const chunk = z.object({ type: z.literal('text'), text: z.string() }).safeParse(update.content)
          if (chunk.success) { reply += chunk.data.text; publish(chunk.data.text) }
        },
        onPermission: async request => {
          const reject = () => request.options.find(item => item.kind === 'reject_once')?.optionId ?? null
          if (this.options.reviewOnly) return reject()
          const rawAction = request.toolCall.action
          if (typeof rawAction !== 'string' || /[\x00-\x1f\x7f]/.test(rawAction)
            || !/^[a-z][a-z0-9_-]*:.*\S.*$/.test(rawAction)) return reject()
          let allowed = evaluatePermission(this.role.permissions, rawAction).decision === 'auto_approve'
          if (!allowed && this.options.toolApprovalHandler) {
            const title = typeof request.toolCall.title === 'string' && request.toolCall.title.trim() ? request.toolCall.title.trim() : undefined
            const result = await this.options.toolApprovalHandler.requestApproval({
              actionSummary: rawAction,
              payload: { toolCallId: request.toolCall.toolCallId, action: rawAction, ...(title && { title }) },
            })
            allowed = result.status === 'approved' && !signal.aborted
          }
          return allowed ? request.options.find(item => item.kind === 'allow_once')?.optionId ?? null : reject()
        } })
      if (this.options.reviewOnly && turn.stopReason !== 'end_turn') throw new Error('Incomplete ACP review: ' + turn.stopReason)
      reply = this.redactText(reply)
      this.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply })
      const result = { text: reply }
      this.board?.events.append({ event_type: 'main_agent_reply', payload_json: JSON.stringify(result) })
      return result
    } catch (error) {
      if (!(signal.aborted && this.sessionReady && this.driver?.getSessionState?.().sessionId)) await this.dropSession()
      if (this.info.driver === 'acp' && error instanceof Error && !('code' in error)) {
        const fallback = this.info.executionMode === 'cli_fallback'
        const missing = 'ENOENT: executable not found: '
        // Windows can report the resolved CLI path if it disappears after start().
        if (fallback ? error.message.startsWith(missing) : error.message === missing + this.driverCommand)
          throw Object.assign(error, { code: 'ENOENT' })
        const cliTimeout = `CLI fallback ${this.driverCommand} timed out`
        const timedOut = fallback
          ? error.message === cliTimeout || error.message.startsWith(cliTimeout + ': ')
          : /^(?:initialize|session\/new|session\/prompt) timed out$/.test(error.message)
        if (timedOut) throw Object.assign(error, { code: 'ETIMEDOUT' })
      }
      if (error instanceof Error && this.redactedSecrets.length) throw new Error(this.redactText(error.message))
      throw error
    } finally {
      this.controller.abort(); this.turnSignal = undefined; this.controller = undefined
      if (pending) options.onTextDelta?.(pending)
    }
  }
  private async piPrompt(agent: Agent, text: string, { onTextDelta, onToolUpdate, signal }: PromptOptions) {
    this.board?.events.append({ event_type: 'main_agent_prompt', payload_json: JSON.stringify({ text }) })
    const unsubscribe = agent.subscribe(event => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') onTextDelta?.(event.assistantMessageEvent.delta)
      if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') onToolUpdate?.(event)
    })
    const abort = () => agent.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await agent.prompt(text)
      if (this.redactedSecrets.length) agent.state.messages = agent.state.messages.map(m => this.redactMessage(m))
      const message = agent.state.messages.at(-1)
      if (this.options.reviewOnly && (message?.role !== 'assistant' || message.stopReason !== 'stop'))
        throw new Error('Incomplete Pi review')
      const reply = { text: message?.role === 'assistant' ? message.content.filter(c => c.type === 'text').map(c => c.text).join('') : '',
        ...(agent.state.errorMessage && { errorMessage: this.redactText(agent.state.errorMessage) }) }
      this.board?.events.append({ event_type: 'main_agent_reply', payload_json: JSON.stringify(reply) })
      return reply
    } finally {
      if (this.redactedSecrets.length) agent.state.messages = agent.state.messages.map(m => this.redactMessage(m))
      signal?.removeEventListener('abort', abort)
      unsubscribe()
    }
  }
  private sensitive() {
    return this.mainMcp ? [...this.redactedSecrets, this.mainMcp.token] : this.redactedSecrets
  }
  private redactText(value: string) {
    return this.sensitive().reduce((text, secret) => text.replaceAll(secret, '[REDACTED]'), value)
  }
  private redactMessage(message: AgentMessage): AgentMessage {
    if (!this.redactedSecrets.length || message.role !== 'assistant') return message
    const content = message.content.map(block =>
      block.type === 'text' ? { ...block, text: this.redactText(block.text) }
        : block.type === 'thinking' ? { ...block, thinking: this.redactText(block.thinking) }
          : block)
    const diagnostics = message.diagnostics?.map(item => ({
      ...item,
      ...(item.error && { error: { ...item.error, message: this.redactText(item.error.message) } }),
    }))
    return {
      ...message,
      content,
      ...(diagnostics && { diagnostics }),
      ...(message.errorMessage !== undefined && { errorMessage: this.redactText(message.errorMessage) }),
    }
  }
  private async dropSession() {
    this.externalId = undefined
    const driver = this.driver
    this.driver = undefined
    this.sessionReady = false
    const mcp = this.mainMcp
    this.mainMcp = undefined
    await Promise.all([driver?.close(), mcp?.close()])
  }
  reset() {
    if (this.isRunning()) throw new Error('A prompt is already running')
    this.agent?.reset()
    this.history = []
    return this.dropSession()
  }
  abort() { this.controller?.abort(); this.agent?.abort() }
  async close() { this.closed = true; this.abort(); await this.dropSession(); await this.agent?.waitForIdle() }
  isRunning() { return !!this.controller }
  getAttachCommand() { return this.sessionReady ? this.driver?.getAttachCommand?.() : undefined }
  getSessionState(): ReturnType<AcpSessionDriver['getSessionState']> {
    return this.driver?.getSessionState?.() ?? { sessionId: this.externalId }
  }
  async configure({ modelId, modeId }: { modelId?: string; modeId?: string }) {
    if (!this.driver?.setModel || !this.driver.setMode || !this.sessionReady) throw new Error('No configurable ACP session')
    if (modelId) await this.driver.setModel(modelId)
    if (modeId) await this.driver.setMode(modeId)
  }
  getMessages() { return this.agent ? this.agent.state.messages.map(m => this.redactMessage(m)) : [...this.history] }
  getCompiledConfigHash() { return this.compiled.compiledConfigHash }
  getRuntimeInfo() { return this.info }
}
export function createMainAgent(options: MainAgentOptions) { return new MainAgent(options) }

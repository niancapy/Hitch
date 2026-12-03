import { Agent, type AgentOptions, type AgentEvent } from '@earendil-works/pi-agent-core'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import type { Api, Model } from '@earendil-works/pi-ai'
import { compileRole, type SecretProvider, type Vault } from '@hitch/core-assets'
import { AcpSessionDriver, evaluatePermission, resolveAcpPreset } from '@hitch/core-drivers'
import { MainAgentRuntimeSchema, type MainAgentRuntime, type MainAgentRuntimeSummary, type Role, type ProviderConfig } from '@hitch/shared'
import { z } from 'zod'
import { resolve } from 'node:path'
import { resolveProviderModel } from './provider.js'
import { MemoryStore } from './memory.js'
import { createMainAgentTools, type MainAgentToolsOptions } from './tools.js'

export interface MainAgentOptions extends Omit<MainAgentToolsOptions, 'role' | 'memory'> {
  vault: Vault
  vaultDir: string
  roleId?: string
  model?: Model<Api>
  provider?: ProviderConfig
  runtime?: MainAgentRuntime
  env?: NodeJS.ProcessEnv
  builtinBlackboard?: { url: string; token: string }
  driverFactory?(role: Role): Pick<AcpSessionDriver, 'start' | 'createSession' | 'prompt' | 'close'>
  getApiKey?: AgentOptions['getApiKey']
  streamFn?: AgentOptions['streamFn']
  secretProvider?: SecretProvider
  memoryContextFiles?: string[]
}
export interface PromptOptions {
  signal?: AbortSignal
  onTextDelta?: (delta: string) => void
  onToolUpdate?: (event: Extract<AgentEvent, { type: 'tool_execution_start' | 'tool_execution_update' | 'tool_execution_end' }>) => void
}
export class MainAgent {
  private agent?: Agent
  private driver?: ReturnType<NonNullable<MainAgentOptions['driverFactory']>>
  private sessionReady = false
  private controller?: AbortController
  private closed = false
  private history: { role: 'assistant' | 'user'; content: string }[] = []
  private info: MainAgentRuntimeSummary
  private compiled
  private role
  private memory
  private board
  private providerKey?: string
  private factory?: () => NonNullable<MainAgent['driver']>
  constructor(private options: MainAgentOptions) {
    const { vault, roleId = 'main' } = options
    const base = vault.roles.get(roleId)
    if (!base) throw new Error('Unknown role: ' + roleId)
    if (base.kind !== 'main') throw new Error(roleId + ': expected main role')
    const runtime = MainAgentRuntimeSchema.parse(options.runtime ?? (base.runtime.driver === 'acp'
      ? { driver: 'acp', cliPreset: base.runtime.cli_preset } : { driver: base.runtime.driver, provider: options.provider }))
    const modelProfile = runtime.modelProfile ?? base.runtime.model_profile
    this.role = { ...base, runtime: { ...base.runtime, driver: runtime.driver, model_profile: modelProfile } }
    if (runtime.driver === 'acp') {
      this.role.runtime.cli_preset = runtime.cliPreset
      this.role.mcps = base.mcps.filter(binding => {
        const server = Object.hasOwn(vault.registry.servers, binding.id) ? vault.registry.servers[binding.id] : undefined
        if (!server) throw new Error('Unknown MCP: ' + binding.id)
        return server.acp_passthrough && [server.tool_filter, binding.tool_filter_override].every(f => !f?.allow && !f?.deny?.length)
      })
      const preset = resolveAcpPreset(runtime.cliPreset, {
        ...(runtime.command !== undefined && { command: runtime.command }),
        ...(runtime.args !== undefined && { args: runtime.args }),
      }, options.env)
      this.factory = () => options.driverFactory?.(this.role) ?? new AcpSessionDriver(preset)
    }
    this.compiled = compileRole({ ...vault, roles: new Map(vault.roles).set(roleId, this.role) }, { roleId,
      resolveSecrets: runtime.driver === 'acp', builtinBlackboard: options.builtinBlackboard, secretProvider: options.secretProvider })
    this.board = options.board
    this.memory = new MemoryStore(options.vaultDir)
    if (runtime.driver === 'acp') {
      this.info = { driver: 'acp', cliPreset: runtime.cliPreset, modelProfile }
      return
    }
    const provider = runtime.provider && resolveProviderModel(runtime.provider, options.env, options.secretProvider)
    this.providerKey = provider?.getApiKey()
    const model = provider?.model ?? options.model
    if (!model) throw new Error('Pi requires a configured model')
    this.info = { driver: 'pi', modelProfile, provider: provider?.summary }
    this.agent = new Agent({ getApiKey: provider?.getApiKey ?? options.getApiKey, streamFn: options.streamFn ?? streamSimple, toolExecution: 'sequential',
      async transformContext(messages, signal) { signal?.throwIfAborted(); return messages },
      initialState: { model, systemPrompt: this.context(), tools: createMainAgentTools({ ...options, role: this.role, memory: this.memory }) } })
  }
  private context() {
    return [this.compiled.snapshot.systemPrompt, this.memory.loadContext(this.options.memoryContextFiles)].filter(Boolean).join('\n\n')
  }
  async prompt(text: string, options: PromptOptions = {}) {
    if (this.closed) throw new Error('Main agent closed')
    options.signal?.throwIfAborted()
    if (this.controller) throw new Error('A prompt is already running')
    this.controller = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, this.controller.signal]) : this.controller.signal
    try {
      if (this.agent) return await this.piPrompt(this.agent, text, { ...options, signal })
      const driver = this.driver ??= this.factory!()
      this.board?.events.append({ event_type: 'main_agent_prompt', payload_json: JSON.stringify({ text }) })
      const first = !this.sessionReady
      if (first) {
        const cancelStart = () => { void driver.close() }
        signal.addEventListener('abort', cancelStart, { once: true })
        try {
          await driver.start()
          signal.throwIfAborted()
          await driver.createSession({ cwd: resolve(this.options.vaultDir, '..'), mcpServers: this.compiled.runtime!.mcpServers })
          this.sessionReady = true
        } finally { signal.removeEventListener('abort', cancelStart) }
      }
      let reply = ''
      await driver.prompt(first ? this.context() + '\n\n' + text : text, { signal,
        timeoutMs: this.role.permissions.limits.timeout_sec * 1000,
        onUpdate: update => {
          if (update.sessionUpdate !== 'agent_message_chunk') return
          const chunk = z.object({ type: z.literal('text'), text: z.string() }).safeParse(update.content)
          if (chunk.success) { reply += chunk.data.text; options.onTextDelta?.(chunk.data.text) }
        },
        onPermission: async request => {
          const action = request.toolCall.action
          let allowed = typeof action === 'string' && !/[\x00-\x1f]/.test(action)
            && evaluatePermission(this.role.permissions, action).decision === 'auto_approve'
          if (!allowed && this.options.toolApprovalHandler) {
            const result = await this.options.toolApprovalHandler.requestApproval({ actionSummary: typeof action === 'string' ? action : 'ACP tool request',
              payload: { toolCallId: request.toolCall.toolCallId } })
            allowed = result.status === 'approved' && !signal.aborted
          }
          return request.options.find(item => item.kind === (allowed ? 'allow_once' : 'reject_once'))?.optionId ?? null
        } })
      this.history.push({ role: 'user', content: text }, { role: 'assistant', content: reply })
      const result = { text: reply }
      this.board?.events.append({ event_type: 'main_agent_reply', payload_json: JSON.stringify(result) })
      return result
    } catch (error) {
      await this.dropSession()
      throw error
    } finally { this.controller = undefined }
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
      const message = agent.state.messages.at(-1)
      const reply = { text: message?.role === 'assistant' ? message.content.filter(c => c.type === 'text').map(c => c.text).join('') : '',
        ...(agent.state.errorMessage && { errorMessage: this.providerKey ? agent.state.errorMessage.replaceAll(this.providerKey, '[REDACTED]') : agent.state.errorMessage }) }
      this.board?.events.append({ event_type: 'main_agent_reply', payload_json: JSON.stringify(reply) })
      return reply
    } finally {
      signal?.removeEventListener('abort', abort)
      unsubscribe()
    }
  }
  private async dropSession() {
    const driver = this.driver
    this.driver = undefined
    this.sessionReady = false
    await driver?.close()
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
  getMessages() { return this.agent ? [...this.agent.state.messages] : [...this.history] }
  getCompiledConfigHash() { return this.compiled.compiledConfigHash }
  getRuntimeInfo() { return this.info }
}
export function createMainAgent(options: MainAgentOptions) { return new MainAgent(options) }

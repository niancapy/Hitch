import { Agent, type AgentOptions, type AgentEvent } from '@earendil-works/pi-agent-core'
import { streamSimple } from '@earendil-works/pi-ai/compat'
import type { Api, Model } from '@earendil-works/pi-ai'
import { compileRole, type SecretProvider, type Vault } from '@hitch/core-assets'
import { MemoryStore } from './memory.js'
import { createMainAgentTools, type MainAgentToolsOptions } from './tools.js'

export interface MainAgentOptions extends Omit<MainAgentToolsOptions, 'role' | 'memory'> {
  vault: Vault
  vaultDir: string
  roleId?: string
  model: Model<Api>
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
  private agent: Agent
  private hash: string
  private board: MainAgentOptions['board']
  constructor(options: MainAgentOptions) {
    const { vault, roleId = 'main', model, getApiKey, streamFn } = options
    const role = vault.roles.get(roleId)
    if (!role) throw new Error('Unknown role: ' + roleId)
    if (role.kind !== 'main' || role.runtime.driver !== 'pi') throw new Error(roleId + ': expected main role with pi driver')
    const compiled = compileRole(vault, { roleId, resolveSecrets: false, secretProvider: options.secretProvider })
    this.hash = compiled.compiledConfigHash
    this.board = options.board
    const memory = new MemoryStore(options.vaultDir)
    const systemPrompt = [compiled.snapshot.systemPrompt, memory.loadContext(options.memoryContextFiles)].filter(Boolean).join('\n\n')
    this.agent = new Agent({ getApiKey, streamFn: streamFn ?? streamSimple, toolExecution: 'sequential',
      async transformContext(messages, signal) { signal?.throwIfAborted(); return messages },
      initialState: { model, systemPrompt, tools: createMainAgentTools({ ...options, role, memory }) } })
  }

  async prompt(text: string, { onTextDelta, onToolUpdate, signal }: PromptOptions = {}) {
    signal?.throwIfAborted()
    if (this.agent.signal) throw new Error('A prompt is already running')
    this.board?.events.append({ event_type: 'main_agent_prompt', payload_json: JSON.stringify({ text }) })
    const unsubscribe = this.agent.subscribe(event => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') onTextDelta?.(event.assistantMessageEvent.delta)
      if (event.type === 'tool_execution_start' || event.type === 'tool_execution_update' || event.type === 'tool_execution_end') onToolUpdate?.(event)
    })
    const abort = () => this.abort()
    signal?.addEventListener('abort', abort, { once: true })
    try {
      await this.agent.prompt(text)
      const message = this.agent.state.messages.at(-1)
      const reply = { text: message?.role === 'assistant' ? message.content.filter(c => c.type === 'text').map(c => c.text).join('') : '',
        ...(this.agent.state.errorMessage && { errorMessage: this.agent.state.errorMessage }) }
      this.board?.events.append({ event_type: 'main_agent_reply', payload_json: JSON.stringify(reply) })
      return reply
    } finally {
      signal?.removeEventListener('abort', abort)
      unsubscribe()
    }
  }
  reset() { this.agent.reset() }
  abort() { this.agent.abort() }
  getMessages() { return [...this.agent.state.messages] }
  getCompiledConfigHash() { return this.hash }
}
export function createMainAgent(options: MainAgentOptions) { return new MainAgent(options) }

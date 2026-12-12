import { execFile } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { SessionAttentionStateSchema, type SessionAttentionState } from '@hitch/shared'
import type { PromptHandlers } from './acp-driver.js'
import type { MainAgentSessionDriver } from './cli-fallback-driver.js'
import type { AcpPreset } from './presets.js'
import { detectHerdrCli } from './detect.js'

const execute = promisify(execFile)

export class HerdrSessionDriver implements MainAgentSessionDriver {
  private name: string
  private program?: string
  private opening?: Promise<string>
  private screen = ''
  private state?: SessionAttentionState
  private stop = new AbortController()
  constructor(private options: {
    sessionId: string; cli: AcpPreset; env?: NodeJS.ProcessEnv; hcArgs?: readonly string[]
    onAttention?(state: SessionAttentionState): void
  }) {
    if (!/^[a-zA-Z0-9_-]+$/.test(options.sessionId)) throw new Error('Invalid terminal session id')
    this.name = 'hitch-' + options.sessionId
  }
  async start() {
    const detected = detectHerdrCli(this.options.env)
    if (!detected.resolvedPath) throw new Error(detected.reason)
    this.program = detected.resolvedPath
  }
  private async invoke(args: string[], signal?: AbortSignal) {
    if (!this.program) throw new Error('Start hc before use')
    const { stdout } = await execute(this.program, [...this.options.hcArgs ?? [], ...args], {
      windowsHide: true, timeout: 10000, killSignal: 'SIGKILL', signal,
      env: { ...process.env, ...this.options.env, ...this.options.cli.env },
    })
    return stdout
  }
  async createSession({ cwd }: { cwd: string }) {
    if (!isAbsolute(cwd)) throw new Error('Expected absolute cwd')
    const { command, args } = this.options.cli
    this.opening = this.invoke(['run', '--name', this.name, '--cwd', cwd, '--bg', '--', command, ...args ?? []])
    try { await this.opening } catch (error) { this.opening = undefined; throw error }
    return this.name
  }
  async send(text: string, signal?: AbortSignal) {
    await this.invoke(['send', this.name, '--', text], signal)
  }
  async read(signal?: AbortSignal) {
    const screen = await this.invoke(['read', this.name], signal)
    const delta = screen.startsWith(this.screen) ? screen.slice(this.screen.length) : screen
    this.screen = screen
    return delta
  }
  async status(signal?: AbortSignal) {
    const state = SessionAttentionStateSchema.parse((await this.invoke(['status', this.name], signal)).trim())
    if (state !== this.state) this.options.onAttention?.(state)
    this.state = state
    return state
  }
  async prompt(text: string, handlers: PromptHandlers = {}) {
    const deadline = AbortSignal.timeout(handlers.timeoutMs ?? 60000)
    const signal = AbortSignal.any([this.stop.signal, deadline, ...handlers.signal ? [handlers.signal] : []])
    await this.send(text, signal)
    for (;;) {
      const state = await this.status(signal)
      const delta = await this.read(signal)
      if (delta) handlers.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: delta } })
      if (state === 'done' || state === 'idle') return { stopReason: 'end_turn' }
      await delay(350, undefined, { signal })
    }
  }
  getAttachCommand() { return 'hc attach ' + this.name }
  async close() {
    this.stop.abort()
    const opening = this.opening
    this.opening = undefined
    if (opening) {
      await opening
      await this.invoke(['kill', this.name])
    }
  }
}

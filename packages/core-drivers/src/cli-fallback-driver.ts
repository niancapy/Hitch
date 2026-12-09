import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import type { AcpSessionDriver, PromptHandlers } from './acp-driver.js'
import { PTY_FALLBACK_PRESETS, resolvePtyFallbackPreset, type AcpPreset } from './presets.js'
import { resolveExecutable } from './detect.js'
import { PtyFallbackDriver } from './pty-fallback-driver.js'

export type MainAgentSessionDriver = Pick<AcpSessionDriver, 'start' | 'createSession' | 'prompt' | 'close'>

type FallbackPreset = keyof typeof PTY_FALLBACK_PRESETS | AcpPreset

class DriverClosedError extends Error {
  constructor(message = 'CLI fallback driver closed') {
    super(message)
    this.name = 'DriverClosedError'
  }
}

export class CliFallbackSessionDriver implements MainAgentSessionDriver {
  private readonly preset: AcpPreset
  private readonly env: NodeJS.ProcessEnv
  private readonly processDriver = new PtyFallbackDriver()
  private executablePath: string | undefined
  private cwd: string | undefined
  private closing: Promise<void> | undefined
  private running: AbortController | undefined
  private activePrompt: Promise<{ stopReason: 'end_turn' }> | undefined

  constructor(preset: FallbackPreset, overrides: Partial<AcpPreset> = {}, env: NodeJS.ProcessEnv = process.env) {
    this.env = env
    this.preset = resolvePtyFallbackPreset(preset, overrides, env)
  }

  async start(): Promise<void> {
    if (this.closing) throw new Error('CLI fallback driver closed')
    if (this.executablePath) throw new Error('CLI fallback driver already started')
    this.executablePath = resolveExecutable(this.preset.command, { ...process.env, ...this.env, ...this.preset.env }) ?? undefined
    if (!this.executablePath) throw new Error(`ENOENT: executable not found: ${this.preset.command}`)
  }

  async createSession(options: Parameters<AcpSessionDriver['createSession']>[0]): Promise<string> {
    if (this.closing) throw new Error('CLI fallback driver closed')
    if (!this.executablePath) throw new Error('CLI fallback driver must be started')
    this.cwd = z.string().refine(isAbsolute, 'cwd must be absolute').parse(options.cwd)
    return randomUUID()
  }

  prompt(text: string, handlers: PromptHandlers = {}) {
    if (this.closing || !this.executablePath || !this.cwd) throw new Error('An open CLI fallback session is required')
    if (this.running) throw new Error('CLI fallback prompt already in progress')
    const operation = this.runPrompt(text, handlers ?? {})
    this.activePrompt = operation
    const clearActive = () => { if (this.activePrompt === operation) this.activePrompt = undefined }
    void operation.then(clearActive, clearActive)
    return operation
  }

  private async runPrompt(text: string, handlers: PromptHandlers) {
    const command = this.executablePath!
    const cwd = this.cwd!
    const runEnv = Object.entries({ ...this.env, ...this.preset.env }).reduce<Record<string, string>>((result, [key, value]) => {
      if (value !== undefined) result[key] = value
      return result
    }, {})
    const controller = new AbortController()
    this.running = controller
    const abortFromSignal = () => controller.abort(handlers.signal?.reason)
    handlers.signal?.addEventListener('abort', abortFromSignal, { once: true })
    if (handlers.signal?.aborted) abortFromSignal()
    try {
      const result = await this.processDriver.run({ command, args: this.preset.args ?? [],
        cwd, env: runEnv, stdin: z.string().parse(text),
        timeoutMs: handlers.timeoutMs, signal: controller.signal,
        onOutput: event => {
          if (event.stream === 'stdout') handlers.onUpdate?.({ sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: event.chunk } })
        } })
      if (!result.ok) {
        if (result.aborted && controller.signal.reason instanceof DriverClosedError) {
          throw controller.signal.reason
        }
        const state = result.timedOut ? 'timed out' : result.aborted ? 'was cancelled'
          : `exited with code ${result.exitCode ?? result.signal ?? 'unknown'}`
        const detail = result.stderr.trim()
        throw new Error(`CLI fallback ${this.preset.command} ${state}${detail ? `: ${detail}` : ''}`)
      }
      return { stopReason: 'end_turn' as const }
    } finally {
      handlers.signal?.removeEventListener('abort', abortFromSignal)
      this.running = undefined
    }
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    const active = this.activePrompt
    this.running?.abort(new DriverClosedError(`CLI fallback ${this.preset.command} was cancelled: driver closed`))
    this.closing = (async () => {
      if (!active) return
      try {
        await active
      } catch (error) {
        if (!(error instanceof DriverClosedError)) throw error
      }
    })()
    return this.closing
  }
}

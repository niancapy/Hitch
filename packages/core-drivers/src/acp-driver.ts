import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { isAbsolute } from 'node:path'
import { z } from 'zod'

import { McpServerSchema } from '@hitch/shared'
import { resolveAcpPreset, type AcpPreset, type CliPresetName } from './presets.js'
import { processGroup, signalGroup } from './process-group.js'

const object = z.record(z.string(), z.unknown())
const id = z.union([z.string(), z.number().int()])
const rpc = { jsonrpc: z.literal('2.0') }
const frameSchema = z.union([
  z.strictObject({ ...rpc, id, result: object }),
  z.strictObject({ ...rpc, id, error: z.object({ code: z.number().int(), message: z.string() }) }),
  z.strictObject({ ...rpc, method: z.string(), id: id.optional(), params: object.optional() }),
])
const string = z.string()
const content = z.discriminatedUnion('type', [
  z.looseObject({ type: z.literal('text'), text: string }),
  z.looseObject({ type: z.literal('image'), data: string, mimeType: string }),
  z.looseObject({ type: z.literal('audio'), data: string, mimeType: string }),
  z.looseObject({ type: z.literal('resource_link'), name: string, uri: string }),
  z.looseObject({ type: z.literal('resource'), resource: z.union([
    z.looseObject({ uri: string, text: string }), z.looseObject({ uri: string, blob: string }),
  ]) }),
])
const configFields = { id: string, name: string }
const choices = z.array(z.looseObject({ value: string, name: string }))
const configOption = z.discriminatedUnion('type', [
  z.looseObject({ ...configFields, type: z.literal('select'), currentValue: string,
    options: z.union([choices, z.array(z.looseObject({ group: string, name: string, options: choices }))]) }),
  z.looseObject({ ...configFields, type: z.literal('boolean'), currentValue: z.boolean() }),
])
const updateFields = {
  agent_message_chunk: { content },
  agent_thought_chunk: { content },
  user_message_chunk: { content },
  tool_call: { toolCallId: string, title: string },
  tool_call_update: { toolCallId: string },
  plan: { entries: z.array(z.looseObject({ content: string, priority: z.enum(['high', 'medium', 'low']),
    status: z.enum(['pending', 'in_progress', 'completed']) })) },
  plan_removed: { planId: string.min(1) },
  available_commands_update: { availableCommands: z.array(z.looseObject({ name: string, description: string })) },
  current_mode_update: { currentModeId: string },
  config_option_update: { configOptions: z.array(configOption) },
  session_info_update: {},
  usage_update: { used: z.number(), size: z.number() },
}
const knownUpdates = new Map(Object.entries(updateFields).map(([name, fields]) => [name, z.looseObject(fields)]))
const updateSchema = z.looseObject({ sessionUpdate: string.min(1) }).superRefine((update, ctx) => {
  const result = knownUpdates.get(update.sessionUpdate)?.safeParse(update)
  if (result && !result.success) {
    for (const issue of result.error.issues) ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
  }
})
const permissionSchema = z.object({
  sessionId: z.string(),
  toolCall: z.looseObject({ toolCallId: z.string() }),
  options: z.array(z.looseObject({ optionId: z.string().min(1), name: z.string(), kind: z.enum(['allow_once', 'allow_always', 'reject_once', 'reject_always']) })),
})
const pair = z.object({ name: z.string().min(1), value: z.string() })
const rawServer = z.union([
  z.looseObject({ name: z.string().min(1), type: z.literal('stdio').optional(), command: z.string().min(1),
    args: z.array(z.string()), env: z.array(pair) }),
  z.looseObject({ name: z.string().min(1), type: z.enum(['http', 'sse']), url: z.httpUrl(), headers: z.array(pair) }),
])
const pairs = (values: Record<string, string> = {}) => Object.entries(values).map(([name, value]) => ({ name, value }))
const servers = z.record(z.string().min(1), McpServerSchema).transform(mapping =>
  Object.entries(mapping).map(([name, server]) => {
    if (server.tool_filter?.allow !== undefined || server.tool_filter?.deny?.length) {
      throw new Error('ACP cannot enforce tool_filter for MCP server ' + name)
    }
    if (server.transport === 'stdio') return { name, command: server.command, args: server.args ?? [], env: pairs(server.env) }
    if ('builtin' in server) throw new Error('Builtin MCP requires a resolved URL: ' + name)
    return { name, type: 'http', url: server.url, headers: pairs(server.headers) }
  }))
const sessionSchema = z.object({
  cwd: z.string().refine(isAbsolute, 'cwd must be absolute'),
  mcpServers: z.union([z.array(rawServer), servers]).default([]),
})

export interface PromptHandlers {
  timeoutMs?: number
  signal?: AbortSignal
  onUpdate?(update: z.infer<typeof updateSchema>): void
  /** Select an offered option ID, or return null to cancel. */
  onPermission?(request: z.infer<typeof permissionSchema>): string | null | undefined | Promise<string | null | undefined>
}

interface Pending {
  id: number
  handlers: PromptHandlers
  resolve(value: Record<string, unknown>): void
  reject(error: Error): void
}

export class AcpSessionDriver {
  private readonly preset: AcpPreset
  private child?: ChildProcessWithoutNullStreams
  private stopWindowsTree?: (child: ChildProcessWithoutNullStreams) => Promise<void>
  private exited?: Promise<void>
  private closing?: Promise<void>
  private ready = false
  private sessionId?: string
  private nextId = 0
  private pending?: Pending

  constructor(preset: AcpPreset | CliPresetName, overrides?: Partial<AcpPreset>) {
    this.preset = resolveAcpPreset(preset, overrides)
  }

  async start({ timeoutMs }: { timeoutMs?: number } = {}): Promise<void> {
    if (this.closing) throw new Error('ACP driver closed')
    if (this.child) throw new Error('ACP driver already started')
    const { command, args, env } = this.preset
    const processEnv = { ...process.env, ...env }
    const group = processGroup(command, args ?? [], processEnv)
    this.stopWindowsTree = group.stop
    const child = spawn(group.command, group.args, {
      env: processEnv, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: 'pipe',
      ...(group.argv0 !== undefined && { argv0: group.argv0 }),
      ...(group.windowsVerbatimArguments && { windowsVerbatimArguments: true }),
    })
    this.child = child
    const fail = (error: Error) => { void this.shutdown(error) }
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-4096) })
    for (const emitter of [child, child.stdin, child.stdout, child.stderr]) emitter.on('error', fail)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    let frameQueue = Promise.resolve()
    lines.on('line', (line: string) => {
      frameQueue = frameQueue.then(() => {
        if (!this.closing) return this.receive(line)
      }).catch(fail)
    })
    // Pipe EOF may precede the exit event. Allow the exit code and stderr to arrive.
    let eofTimer: NodeJS.Timeout
    lines.on('close', () => {
      eofTimer = setTimeout(() => fail(new Error('ACP stdout closed: ' + stderr)), 50)
    })
    child.once('exit', (code, signal) => fail(new Error(`ACP exited (${code ?? signal}): ${stderr}`)))
    this.exited = new Promise(resolve => child.once('close', () => {
      clearTimeout(eofTimer)
      resolve()
    }))
    try {
      const result = await this.request('initialize', { protocolVersion: 1, clientCapabilities: {} }, { timeoutMs })
      z.object({ protocolVersion: z.literal(1) }).parse(result)
      this.ready = true
    } catch (error) {
      await this.close()
      throw error
    }
  }

  async createSession({ timeoutMs, ...options }: z.input<typeof sessionSchema> & { timeoutMs?: number }): Promise<string> {
    if (!this.ready || this.closing) throw new Error('ACP driver must be started and open')
    const result = await this.request('session/new', sessionSchema.parse(options), { timeoutMs })
    this.sessionId = z.string().min(1).parse(result.sessionId)
    return this.sessionId
  }

  async prompt(text: string, handlers: PromptHandlers = {}) {
    if (this.closing || !this.sessionId) throw new Error('An open ACP session is required')
    const result = await this.request('session/prompt', {
      sessionId: this.sessionId, prompt: [{ type: 'text', text: z.string().parse(text) }],
    }, handlers)
    return z.looseObject({ stopReason: z.string() }).parse(result)
  }

  private async request(method: string, params: object, handlers: PromptHandlers = {}) {
    if (this.pending) throw new Error('ACP request already in progress')
    const timeout = z.number().int().positive().max(2147483647).parse(handlers.timeoutMs ?? 60000)
    const { signal } = handlers
    signal?.throwIfAborted()
    const requestId = ++this.nextId
    const abort = () => { void this.shutdown(new Error('ACP request aborted', { cause: signal?.reason })) }
    const timer = setTimeout(() => { void this.shutdown(new Error(method + ' timed out')) }, timeout)
    try {
      return await new Promise<Record<string, unknown>>((resolve, reject) => {
        this.pending = { id: requestId, handlers, resolve, reject }
        signal?.addEventListener('abort', abort, { once: true })
        this.send({ id: requestId, method, params })
      })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      this.pending = undefined
    }
  }

  private send(fields: object) {
    this.child!.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
  }

  private async receive(line: string) {
    const frame = frameSchema.parse(JSON.parse(line))
    const pending = this.pending
    if (!('method' in frame)) {
      if (!pending || frame.id !== pending.id) return
      if ('error' in frame) pending.reject(new Error(frame.error.message))
      else pending.resolve(frame.result)
      return
    }
    if (frame.method === 'session/update' && frame.id === undefined) {
      const { sessionId, update } = z.object({ sessionId: z.string(), update: updateSchema }).parse(frame.params)
      if (sessionId === this.sessionId) pending?.handlers.onUpdate?.(update)
      return
    }
    if (frame.id === undefined) return
    if (frame.method !== 'session/request_permission') {
      this.send({ id: frame.id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    try {
      const request = permissionSchema.parse(frame.params)
      const optionId = request.sessionId === this.sessionId
        ? await pending?.handlers.onPermission?.(request) : null
      if (this.closing || pending !== this.pending) return
      if (optionId != null && !request.options.some(option => option.optionId === optionId)) {
        throw new Error('Unknown permission option')
      }
      const outcome = optionId == null ? { outcome: 'cancelled' } : { outcome: 'selected', optionId }
      this.send({ id: frame.id, result: { outcome } })
    } catch (error) {
      if (!this.closing) this.send({ id: frame.id, error: { code: -32603, message: String(error) } })
      throw error
    }
  }

  close(): Promise<void> {
    return this.shutdown(new Error('ACP driver closed'))
  }

  private shutdown(reason: Error): Promise<void> {
    if (this.closing) return this.closing
    this.pending?.reject(reason)
    const child = this.child
    this.closing = (async () => {
      if (!child) return
      if (this.stopWindowsTree) {
        await this.stopWindowsTree(child)
        child.stdin.end()
        await this.exited
        return
      }
      child.stdin.end()
      signalGroup(child, 'SIGTERM')
      const timer = setTimeout(() => signalGroup(child, 'SIGKILL'), 250)
      try {
        await this.exited
      } finally {
        clearTimeout(timer)
        // A descendant may have closed its inherited pipes and outlived the leader.
        signalGroup(child, 'SIGKILL')
      }
    })()
    // Transport events initiate shutdown without a caller. close() returns the
    // original promise, including any process-tree cleanup error.
    void this.closing.catch(error => this.pending?.reject(error))
    return this.closing
  }
}

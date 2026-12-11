import { spawn } from 'node:child_process'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { processGroup, signalGroup } from './process-group.js'

interface RunOptions {
  command: string
  args?: readonly string[]
  cwd: string
  env?: Record<string, string>
  stdin?: string
  timeoutMs?: number
  maxOutputChars?: number
  signal?: AbortSignal
  onOutput?(event: { stream: 'stdout' | 'stderr', chunk: string }): void
}

export class PtyFallbackDriver {
  async run({ command, args = [], cwd, env, stdin, timeoutMs = 120000,
    maxOutputChars = 16000, signal, onOutput }: RunOptions) {
    z.string().trim().min(1).parse(command)
    z.string().refine(isAbsolute, 'cwd must be absolute').parse(cwd)
    z.int().positive().max(2147483647).parse(timeoutMs)
    z.int().nonnegative().parse(maxOutputChars)
    const start = Date.now()
    const output = { stdout: '', stderr: '' }
    let truncated = false
    let timedOut = false
    let aborted = signal?.aborted ?? false
    if (aborted) return { ok: false, exitCode: null, signal: null, timedOut, aborted, durationMs: 0, ...output, truncated }

    const processEnv = { ...process.env, ...env }
    const group = processGroup(command, args, processEnv)
    const child = spawn(group.command, group.args, { cwd, env: processEnv, shell: false, windowsHide: true,
      detached: process.platform !== 'win32', stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      ...(group.argv0 !== undefined && { argv0: group.argv0 }),
      ...(group.windowsVerbatimArguments && { windowsVerbatimArguments: true }) })
    let failure: Error | undefined
    let killTimer: NodeJS.Timeout | undefined
    let rejectCleanup: (error: unknown) => void
    const closed = new Promise<[number | null, NodeJS.Signals | null]>((resolve, reject) => {
      rejectCleanup = reject
      child.once('close', (code, name) => resolve([code, name]))
    })
    let treeKilled: Promise<void> | undefined
    const stop = () => {
      if (killTimer || treeKilled) return
      if (group.stop) {
        treeKilled = group.stop(child)
        void treeKilled.catch(rejectCleanup)
        return
      }
      signalGroup(child, 'SIGTERM')
      killTimer = setTimeout(() => signalGroup(child, 'SIGKILL'), 250)
    }
    const abort = () => { aborted = true; stop() }
    const timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    const fail = (error: Error) => { failure ??= error; stop() }
    child.on('error', fail)
    child.stdin?.on('error', fail)
    for (const stream of ['stdout', 'stderr'] as const) {
      child[stream]!.on('error', fail).setEncoding('utf8').on('data', (chunk: string) => {
        const remaining = maxOutputChars - output[stream].length
        truncated ||= chunk.length > remaining
        output[stream] += chunk.slice(0, remaining)
        try { onOutput?.({ stream, chunk }) }
        catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
      })
    }
    child.stdin?.end(stdin)
    try {
      const [exitCode, exitSignal] = await closed
      await treeKilled
      if (failure) throw failure
      return { ok: exitCode === 0 && !timedOut && !aborted, exitCode, signal: exitSignal,
        timedOut, aborted, durationMs: Date.now() - start, ...output, truncated }
    } finally {
      clearTimeout(timer)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', abort)
      if (group.stop) await group.stop(child)
      else signalGroup(child, 'SIGKILL')
    }
  }
}

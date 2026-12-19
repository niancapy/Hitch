import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, isIPv6, type AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const option = { type: 'string', multiple: true } as const
export const sshFlags = { ssh: option, 'ssh-port': option, 'remote-port': option, identity: option }
type Flags = Partial<Record<keyof typeof sshFlags, string[]>>

function port(value: string, name: string) {
  if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error('Invalid --' + name)
  return Number(value)
}

export function sshOptions(values: Flags, defaultPort: number, fallback?: string) {
  for (const key of Object.keys(sshFlags) as (keyof Flags)[]) {
    if (values[key] && values[key].length > 1) throw new Error('Duplicate --' + key)
  }
  const target = values.ssh?.[0] ?? fallback
  const sshPort = values['ssh-port']?.[0]
  const remote = values['remote-port']?.[0]
  const identity = values.identity?.[0]
  if (target === undefined) {
    if (sshPort !== undefined || remote !== undefined || identity !== undefined) throw new Error('SSH options require --ssh')
    return
  }
  const match = /^(?:[a-zA-Z0-9_][\w.-]*@)?([\w.:-]+|\[[\da-fA-F:]+\])$/.exec(target)
  const host = match?.[1]
  if (!host || !(/^[a-zA-Z0-9_][\w.-]*$/.test(host) || isIPv6(host.replace(/^\[|\]$/g, ''))))
    throw new Error('Invalid --ssh [user@]host')
  const config = process.env.HITCH_SSH_CONFIG || undefined
  for (const path of [identity, config]) {
    if (path !== undefined && (!path.trim() || /^-|\0|\r|\n/.test(path))) throw new Error('Invalid SSH file path')
  }
  const args: string[] = []
  if (config) args.push('-F', config)
  if (sshPort !== undefined) args.push('-p', String(port(sshPort, 'ssh-port')))
  if (identity) args.push('-i', identity)
  return { target, args, sshPort, remote: remote === undefined ? defaultPort : port(remote, 'remote-port') }
}

async function loopbackPort() {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function waitForHitch(url: string, remote: number, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(15000)
  while (!timeout.aborted) {
    signal.throwIfAborted()
    const probe = AbortSignal.any([signal, timeout, AbortSignal.timeout(2000)])
    try {
      const response = await fetch(url + '/health', { signal: probe, redirect: 'manual' })
      const health = await response.json() as Record<string, unknown> | null
      if (!response.ok || health?.status !== 'ok' || health.port !== remote ||
          typeof health.pid !== 'number' || !Number.isSafeInteger(health.pid) || health.pid < 1 ||
          typeof health.pendingApprovals !== 'number' || !Number.isSafeInteger(health.pendingApprovals) || health.pendingApprovals < 0)
        throw new Error('Expected a Hitch service on remote port ' + remote)
      return health
    } catch (error) {
      if (error instanceof SyntaxError) throw new Error('Invalid Hitch /health on remote port ' + remote, { cause: error })
      if (!probe.aborted && !(error instanceof TypeError)) throw error
      await delay(100, undefined, { signal })
    }
  }
  throw new Error('Timed out waiting for Hitch on remote port ' + remote)
}

type Tunnel = NonNullable<ReturnType<typeof sshOptions>>

export async function withSsh<T>(options: Tunnel,
  work: (url: string, signal: AbortSignal, health: Record<string, unknown>) => Promise<T>, stop?: AbortSignal) {
  const local = await loopbackPort()
  stop?.throwIfAborted()
  const url = 'http://127.0.0.1:' + local
  const child = spawn('ssh', [
    '-N', '-T', '-L', '127.0.0.1:' + local + ':127.0.0.1:' + options.remote,
    '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-o', 'ControlPath=none', '-o', 'ForkAfterAuthentication=no', '-o', 'PermitLocalCommand=no',
    ...options.args, '--', options.target,
  ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] })
  const lifetime = new AbortController()
  const signal = stop ? AbortSignal.any([stop, lifetime.signal]) : lifetime.signal
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096) })
  const closed = new Promise<void>(resolve => {
    child.once('error', error => lifetime.abort(error))
    child.once('close', (code, reason) => {
      lifetime.abort(new Error('SSH disconnected (' + (reason ?? code) + '): ' + stderr.trim()))
      resolve()
    })
  })
  const interrupt = (name: NodeJS.Signals) => lifetime.abort(new Error('SSH interrupted by ' + name))
  const kill = () => {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const name of signals) process.on(name, interrupt)
  process.on('exit', kill)
  try {
    const health = await waitForHitch(url, options.remote, signal)
    signal.throwIfAborted()
    // Let the client finish closing readline, Ink and active requests before releasing the tunnel.
    const result = await work(url, signal, health)
    signal.throwIfAborted()
    return result
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill()
    const force = setTimeout(kill, 1000)
    await closed
    clearTimeout(force)
    for (const name of signals) process.off(name, interrupt)
    process.off('exit', kill)
  }
}

export async function sshBridge(argv: string[], input: NodeJS.ReadableStream, output: NodeJS.WritableStream) {
  const { values } = parseArgs({ args: argv, options: sshFlags })
  const options = sshOptions(values, process.env.HITCH_MODE === 'prod' ? 7420 : 7421)
  if (!options) throw new Error('Expected --ssh [user@]host')
  const stop = new AbortController()
  const eof = new Error('SSH bridge stdin closed')
  const end = () => stop.abort(eof)
  const fail = (error: Error) => stop.abort(error)
  input.once('end', end)
  input.once('close', end)
  input.once('error', fail)
  output.once('error', fail)
  input.resume()
  try {
    await withSsh(options, async (url, signal, health) => {
      output.write(JSON.stringify({ url, instanceId: health.instanceId }) + '\n')
      if (!signal.aborted) await once(signal, 'abort')
    }, stop.signal)
  } catch (error) {
    if (error !== eof) throw error
  } finally {
    input.off('end', end)
    input.off('close', end)
    input.off('error', fail)
    output.off('error', fail)
    input.pause()
  }
}

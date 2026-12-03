import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import type { Artifact, Task } from '@hitch/shared'
import { Client } from './client.js'
import { service } from './service.js'

const usage = {
  chat: '', ask: '"message"', run: '<role> "goal"', play: '<playbook> "goal"', tasks: '',
  logs: '<taskId> [--no-follow] [--after-seq N]', diff: '<taskId>', approvals: '', approve: '<id>',
  reject: '<id> -m "message"', 'vault check': '', 'vault compile': '<role>', nodes: '',
  'daemon start': '[--port N]', 'daemon stop': '', 'daemon status': '', promote: '<branch>', rollback: '',
}
const help = ['hitch [--url URL] [--token TOKEN] [--json] [--mode dev|prod] [--help|-h]',
  ...Object.entries(usage).map(([cmd, args]) => '  hitch ' + cmd + ' ' + args)].join('\n')

function integer(value: string, name: string, min: number, max: number) {
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error('Invalid ' + name)
  return n
}

function execute(cmd: string, args: string[], cwd: string, timeout: number) {
  // Scripts can start builds of their own. Bound the whole process group on POSIX.
  return new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== 'win32'
    const child = spawn(cmd, args, { cwd, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let size = 0
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length
      if (size > 32 * 1024 * 1024) terminate()
      else chunks.push(chunk)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.once('error', reject)
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (code === 0 && !timedOut && size <= 32 * 1024 * 1024) return resolve(Buffer.concat(stdout).toString())
      terminate()
      const message = timedOut ? cmd + ' timed out' : size > 32 * 1024 * 1024 ? cmd + ' output limit exceeded' :
        Buffer.concat(stderr).toString().trim() || cmd + ' exited with ' + (signal ?? code)
      reject(Object.assign(new Error(message), { exitCode: code || 1 }))
    })
    function terminate() {
      if (!child.pid) return
      try { process.kill(grouped ? -child.pid : child.pid, 'SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; terminate() }, timeout)
  })
}

export async function run(argv: string[], root = process.cwd(), input: NodeJS.ReadableStream = process.stdin) {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, url: { type: 'string' },
    token: { type: 'string' }, mode: { type: 'string' }, port: { type: 'string' },
    'no-follow': { type: 'boolean' }, 'after-seq': { type: 'string' }, message: { type: 'string', short: 'm' },
  } })
  if (v.help) { console.log(help); return 0 }
  let cmd = positionals.shift() ?? 'chat'
  if (cmd === 'daemon' || cmd === 'vault') cmd += ' ' + (positionals.shift() ?? '')
  if (!Object.hasOwn(usage, cmd)) throw new Error('Unknown command: ' + cmd + ' (see --help)')
  const syntax = usage[cmd as keyof typeof usage]
  const count = cmd === 'run' || cmd === 'play' ? 2 :
    ['ask', 'logs', 'diff', 'approve', 'reject', 'vault compile', 'promote'].includes(cmd) ? 1 : 0
  if (positionals.length !== count || positionals.some(arg => !arg.trim())) throw new Error('Usage: hitch ' + cmd + ' ' + syntax)
  for (const [flag, context] of Object.entries({ port: 'daemon start', 'after-seq': 'logs', 'no-follow': 'logs', message: 'reject' }))
    if (Object.hasOwn(v, flag) && cmd !== context) throw new Error('--' + flag + ' requires ' + context)
  const mode = v.mode ?? 'dev'
  if (mode !== 'dev' && mode !== 'prod') throw new Error('Expected --mode dev|prod')
  const port = integer(v.port ?? process.env.HITCH_PORT ?? (mode === 'prod' ? '7420' : '7421'), 'port', 1, 65535)
  const url = v.url ?? process.env.HITCH_DAEMON_URL
  const token = v.token ?? process.env.HITCH_AUTH_TOKEN
  const client = new Client(url ?? 'http://127.0.0.1:' + port, token)
  function show(value: unknown) {
    if (!v.json && Array.isArray(value)) console.table(value)
    else console.log(!v.json && typeof value === 'string' ? value : JSON.stringify(value, null, v.json ? undefined : 2))
  }
  const [first = '', second] = positionals
  const id = encodeURIComponent(first)
  const ask = async (text: string) => {
    const reply = await client.request<{ text: string; errorMessage?: string }>('/api/main-agent/prompt', { text })
    if (reply.errorMessage) throw new Error(reply.errorMessage)
    show(v.json ? reply : reply.text)
  }
  switch (cmd) {
    case 'chat': {
      const terminal = input === process.stdin && !!process.stdin.isTTY
      const rl = createInterface({ input, output: process.stdout, terminal, prompt: 'hitch> ' })
      try {
        if (terminal) rl.prompt()
        for await (const line of rl) {
          if (['/exit', '/quit'].includes(line.trim())) break
          if (line.trim()) await ask(line.trim())
          if (terminal) rl.prompt()
        }
      } finally { rl.close() }
      break
    }
    case 'ask': await ask(first); break
    case 'run':
    case 'play':
      show(await client.request('/api/' + (cmd === 'run' ? 'roles' : 'playbooks') + '/' + id + '/run',
        { title: second, goal_md: second, created_by: 'cli' }))
      break
    case 'tasks': {
      const rows = await client.request<Task[]>('/api/tasks')
      show(v.json ? rows : rows.map(({ id, status, current_stage, playbook_id, assigned_role_id, title }) =>
        ({ id, status, current_stage, playbook_id, assigned_role_id, title })))
      break
    }
    case 'approvals':
    case 'nodes': show(await client.request('/api/' + cmd)); break
    case 'approve':
    case 'reject':
      if (cmd === 'reject' && !v.message?.trim()) throw new Error('reject requires -m or --message')
      show(await client.request('/api/approvals/' + id + '/decide', { decided_via: 'cli',
        status: cmd === 'approve' ? 'approved' : 'rejected', decision_note: v.message }))
      break
    case 'logs': {
      const seq = integer(v['after-seq'] ?? '0', 'after-seq', 0, Number.MAX_SAFE_INTEGER)
      if (v['no-follow']) show(await client.request('/api/events?' + new URLSearchParams({ taskId: first, afterSeq: String(seq) })))
      else {
        const stop = new AbortController()
        const abort = () => stop.abort()
        process.once('SIGINT', abort)
        try {
          for await (const event of client.events(first, seq, stop.signal)) show(JSON.parse(event.data))
        } finally { process.off('SIGINT', abort) }
      }
      break
    }
    case 'diff': {
      const { task, artifacts } = await client.request<{ task: Task; artifacts: Artifact[] }>('/api/tasks/' + id)
      const dir = task.worktree_path
      if (dir && statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        const diff = (flags: string[]) => execute('git', ['diff', '--no-ext-diff', '--no-textconv', ...flags, 'main...HEAD', '--'], dir, 30000)
        const stat = await diff(['--stat']), patch = await diff([])
        show(v.json ? { stat, patch } : stat + patch)
      } else {
        const summary = artifacts.filter(a => a.kind === 'diff_summary').sort((a, b) => b.version - a.version)[0]
        show(summary?.content_md ?? '暂无 Diff')
      }
      break
    }
    case 'vault check': {
      const result = await client.request<{ ok: boolean }>('/api/vault/check')
      show(result)
      return result.ok ? 0 : 1
    }
    case 'vault compile': show(await client.request('/api/vault/compile', { role: first })); break
    case 'daemon start':
    case 'daemon stop':
    case 'daemon status': show(await service(cmd.slice(7), root, mode, port, client, token, !!url)); break
    case 'promote':
    case 'rollback': show(await execute('bash', [join(root, 'scripts', cmd + '.sh'), ...positionals], root, 600000)); break
  }
  return 0
}

import { spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import type { Artifact, Task } from '@hitch/shared'
import { Client } from './client.js'
import { doctor } from './doctor.js'
import { service } from './service.js'

import { agentFlags, agentTarget, engineSummary } from './agent.js'

const usage = {
  doctor: '[--json]',
  agent: '[--driver acp --preset NAME | --driver pi --model ID --base-url URL [--api API] [--api-key KEY] [--provider NAME]]',
  tui: '(interactive terminal)', chat: '', ask: '"message"', run: '<role> "goal"', play: '<playbook> "goal"', tasks: '',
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

// Keep the promotion shell alive to run its own reset when a transaction step is interrupted.
const promotionShell = `
cancelled=0
active=
cancel_step() {
  cancelled=1
  if [[ -n $active ]] && kill -TERM -- "-$active" 2>/dev/null; then
    local tick
    for ((tick=0; tick<20; tick++)); do
      kill -0 -- "-$active" 2>/dev/null || break
      sleep 0.05
    done
    if kill -0 -- "-$active" 2>/dev/null; then kill -KILL -- "-$active" 2>/dev/null || true; fi
    wait "$active" || true
  fi
}
trap cancel_step TERM
step() {
  (( cancelled == 0 )) || return 124
  set -m
  command "$@" &
  active=$!
  set +m
  if (( cancelled )); then cancel_step; fi
  local rc=0
  wait "$active" || rc=$?
  active=
  (( cancelled == 0 )) || return 124
  return "$rc"
}
git() {
  if [[ $1 != merge ]]; then command git "$@"; return; fi
  local path rc=0
  local -a missing=()
  # A cancelled checkout may have created files before committing the new index.
  while IFS= read -r -d '' path; do
    if [[ ! -e $path && ! -L $path ]]; then missing+=("$path"); fi
  done < <(command git diff --no-renames --diff-filter=A --name-only -z HEAD "\${!#}" --)
  step git "$@" || rc=$?
  if (( cancelled )); then
    for path in "\${missing[@]}"; do
      if [[ -f $path || -L $path ]]; then command git --literal-pathspecs clean -fx -- "$path" || return; fi
    done
  fi
  return "$rc"
}
pnpm() { step pnpm "$@"; }
script=$1
shift
source "$script"
`

function execute(cmd: string, args: string[], cwd: string, timeout: number, promoting = false) {
  // Scripts can start builds of their own. Bound the whole process group on POSIX.
  return new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== 'win32'
    const child = spawn(cmd, args, { cwd, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let size = 0
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length
      if (size > 32 * 1024 * 1024) interrupt()
      else chunks.push(chunk)
    }
    child.stdout.on('data', collect(stdout))
    child.stderr.on('data', collect(stderr))
    child.once('error', reject)
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(grace)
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
    let grace: NodeJS.Timeout | undefined
    function interrupt() {
      if (!promoting) return terminate()
      if (grace) return
      child.kill('SIGTERM')
      grace = setTimeout(terminate, 30000)
    }
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; interrupt() }, timeout)
  })
}

export async function run(argv: string[], root = process.cwd(), input: NodeJS.ReadableStream = process.stdin, output = process.stdout as NodeJS.WriteStream) {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    ...agentFlags, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, url: { type: 'string' },
    token: { type: 'string' }, mode: { type: 'string' }, port: { type: 'string' },
    'no-follow': { type: 'boolean' }, 'after-seq': { type: 'string' }, message: { type: 'string', short: 'm' },
  } })
  if (v.help) { console.log(help); return 0 }
  const interactive = 'isTTY' in input && input.isTTY === true && output.isTTY === true
  let cmd = positionals.shift() ?? (interactive && !v.json ? 'tui' : 'chat')
  if (cmd === 'daemon' || cmd === 'vault') cmd += ' ' + (positionals.shift() ?? '')
  if (!Object.hasOwn(usage, cmd)) throw new Error('Unknown command: ' + cmd + ' (see --help)')
  const syntax = usage[cmd as keyof typeof usage]
  const count = cmd === 'run' || cmd === 'play' ? 2 :
    ['ask', 'logs', 'diff', 'approve', 'reject', 'vault compile', 'promote'].includes(cmd) ? 1 : 0
  if (positionals.length !== count || positionals.some(arg => !arg.trim())) throw new Error('Usage: hitch ' + cmd + ' ' + syntax)
  for (const [flag, context] of Object.entries({ port: 'daemon start', 'after-seq': 'logs', 'no-follow': 'logs', message: 'reject' }))
    if (Object.hasOwn(v, flag) && cmd !== context) throw new Error('--' + flag + ' requires ' + context)
  if (cmd !== 'agent' && Object.keys(agentFlags).some(key => Object.hasOwn(v, key))) throw new Error('Engine flags require agent')
  const mode = v.mode ?? (cmd === 'doctor' ? process.env.HITCH_MODE : undefined) ?? 'dev'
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
  const ask = async (text: string, stop = new AbortController()) => {
    const abort = () => stop.abort()
    process.once('SIGINT', abort)
    try {
      const reply = await client.request<{ text: string; errorMessage?: string }>('/api/main-agent/prompt', { text }, stop.signal)
      stop.signal.throwIfAborted()
      if (reply.errorMessage) throw new Error(reply.errorMessage)
      show(v.json ? reply : reply.text)
    } finally { process.off('SIGINT', abort) }
  }
  switch (cmd) {
    case 'doctor': {
      const checks = await doctor(root, client)
      show(v.json ? { checks } : checks.map(c => `[${c.status}] ${c.name}: ${c.detail}`).join('\n'))
      return checks.some(c => c.status === 'fail') ? 1 : 0
    }
    case 'agent': {
      const target = agentTarget(v)
      const state = target ? await client.setMainAgentRuntime(target) : await client.getMainAgentRuntime()
      show(v.json ? state : engineSummary(state))
      break
    }
    case 'tui': {
      if (!interactive) throw new Error("hitch tui requires an interactive TTY (use 'hitch chat' for non-TTY REPL)")
      const { startTui } = await import('./tui.js')
      await startTui(client, mode, input as NodeJS.ReadStream, output)
      break
    }
    case 'chat': {
      const terminal = 'isTTY' in input && input.isTTY === true
      const rl = createInterface({ input, output, terminal, prompt: 'hitch> ' })
      const stop = new AbortController()
      let closed = false
      rl.once('close', () => { closed = true })
      rl.once('SIGINT', () => { stop.abort(); rl.close() })
      try {
        if (terminal) rl.prompt()
        for await (const line of rl) {
          if (stop.signal.aborted || ['/exit', '/quit'].includes(line.trim())) break
          if (line.trim()) await ask(line.trim(), stop)
          if (terminal && !closed) rl.prompt()
        }
      } catch (error) {
        if (error !== stop.signal.reason) throw error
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
      show(await execute('bash', ['-c', promotionShell, 'hitch-promote', join(root, 'scripts/promote.sh'), first], root, 600000, true))
      break
    case 'rollback': show(await execute('bash', [join(root, 'scripts', cmd + '.sh'), ...positionals], root, 600000)); break
  }
  return 0
}

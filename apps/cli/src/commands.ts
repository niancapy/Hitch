import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { BoardCardInputSchema, BotInputSchema, type Artifact, type BoardData, type Task } from '@hitch/shared'
import { Client, promptText, type PromptReply } from './client.js'
import { doctor } from './doctor.js'
import { defaultServicePort, ensureService, resolveServerDir, service, serviceUrl } from './service.js'
import { sshFlags, sshOptions, withSsh } from './ssh.js'
import { runUpdate } from './update.js'

import { agentFlags, agentTarget, engineSummary } from './agent.js'

const usage = {
  doctor: '[--json]',
  agent: '[--driver acp --preset NAME | --driver pi --model ID --base-url URL [--api API] [--api-key KEY] [--provider NAME]]',
  tui: '(interactive terminal)', chat: '', ask: '"message"', run: '<role> "goal" [--cwd PATH]', play: '<playbook> "goal" [--cwd PATH]', tasks: '',
  board: '', 'board add': '<title> <goal> --cwd <absolute-git-dir> [--bot <id>] [--ready]',
  'board todo': '<id>', 'board backlog': '<id>', 'board review': '<id>', 'board approve': '<id>', 'board reject': '<id> -m "reason"',
  bots: '', 'bot add': '<name> <role> <path> [path...] [--auto-review]', 'bot pause': '<id>', 'bot resume': '<id>',
  logs: '<taskId> [--no-follow] [--after-seq N]', diff: '<taskId>', approvals: '', approve: '<id>',
  reject: '<id> -m "message"', 'vault check': '', 'vault compile': '<role>', nodes: '',
  'daemon start': '[--port N]', 'daemon stop': '', 'daemon status': '', promote: '<branch>', rollback: '',
  update: '[--check] [--yes] [--restart]',
}
const help = ['hitch [--url URL] [--token TOKEN] [--json] [--mode dev|prod] [--help|-h]',
  '  hitch --ssh [user@]host [--ssh-port N] [--remote-port N] [--identity PATH] <command>',
  '  HITCH_SSH sets the target. HITCH_SSH_CONFIG selects an SSH config. Trust the host key in ssh first.',
  ...Object.entries(usage).map(([cmd, args]) => '  hitch ' + cmd + ' ' + args)].join('\n')

function integer(value: string, name: string, min: number, max: number) {
  const n = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new Error('Invalid ' + name)
  return n
}

// Keep the promotion shell alive to run its own reset when a transaction step is interrupted.
const promotionShell = `
set -o igncr 2>/dev/null || true
cancelled=0
active=
active_winpid=
active_step=
step_seq=0
watcher=
cleanup_watcher() {
  if [[ -n $watcher ]]; then
    if [[ -r /proc/$watcher/winpid ]]; then
      taskkill.exe /T /F /PID "$(cat "/proc/$watcher/winpid")" >/dev/null 2>&1 || true
    fi
    kill -KILL "$watcher" 2>/dev/null || true
    wait "$watcher" 2>/dev/null || true
  fi
}
trap cleanup_watcher EXIT
kill_step_orphans() {
  local tag=$1 pass found p mpid entry matched w
  [[ -n $tag ]] || return 0
  for ((pass=0; pass<3; pass++)); do
    found=0
    for p in /proc/[0-9]*; do
      mpid=\${p#/proc/}
      [[ $mpid == "$$" || $mpid == "$watcher" ]] && continue
      [[ -r $p/environ ]] || continue
      matched=0
      { while IFS= read -r -d '' entry; do
          if [[ $entry == "HITCH_PROMOTE_STEP=$tag" ]]; then matched=1; break; fi
        done < "$p/environ"; } 2>/dev/null || true
      if (( matched )); then
        found=1
        if [[ -r $p/winpid ]]; then
          w=$(cat "$p/winpid" 2>/dev/null || true)
          if [[ -n $w ]]; then taskkill.exe /T /F /PID "$w" >/dev/null 2>&1 || true; fi
        fi
        kill -KILL "$mpid" 2>/dev/null || true
      fi
    done
    (( found )) || break
  done
}
cancel_step() {
  cancelled=1
  if [[ -n $active ]]; then
    if [[ $OSTYPE == msys || $OSTYPE == cygwin ]]; then
      local winpid=$active_winpid
      if [[ -z $winpid && -r /proc/$active/winpid ]]; then
        winpid=$(cat "/proc/$active/winpid" 2>/dev/null || true)
      fi
      if [[ -n $winpid ]]; then
        taskkill.exe /T /F /PID "$winpid" >/dev/null 2>&1 || true
      fi
      kill_step_orphans "$active_step"
    fi
    kill -TERM -- "-$active" "$active" 2>/dev/null || true
    local tick
    for ((tick=0; tick<20; tick++)); do
      kill -0 -- "-$active" 2>/dev/null || kill -0 -- "$active" 2>/dev/null || break
      sleep 0.05
    done
    if kill -0 -- "-$active" 2>/dev/null || kill -0 -- "$active" 2>/dev/null; then
      kill -KILL -- "-$active" "$active" 2>/dev/null || true
    fi
    wait "$active" || true
  fi
}
trap cancel_step TERM
if [[ $OSTYPE == msys || $OSTYPE == cygwin ]]; then
  exec 3<&0
  ( IFS= read -r _ <&3 >/dev/null 2>&1; kill -TERM $$ 2>/dev/null || true ) >/dev/null 2>&1 &
  watcher=$!
  exec 3<&-
fi
step() {
  (( cancelled == 0 )) || return 124
  step_seq=$((step_seq + 1))
  active_step="$$-\${step_seq}"
  set -m
  HITCH_PROMOTE_STEP="$active_step" command "$@" &
  active=$!
  set +m
  active_winpid=
  if [[ $OSTYPE == msys || $OSTYPE == cygwin ]] && [[ -r /proc/$active/winpid ]]; then
    active_winpid=$(cat "/proc/$active/winpid" 2>/dev/null || true)
  fi
  if (( cancelled )); then cancel_step; fi
  local rc=0
  wait "$active" || rc=$?
  active=
  active_winpid=
  active_step=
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
    if [[ $OSTYPE == msys || $OSTYPE == cygwin ]]; then
      local lock
      lock=$(command git rev-parse --git-path index.lock 2>/dev/null || true)
      if [[ -n $lock && -f $lock ]]; then rm -f -- "$lock"; fi
    fi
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

const wslBashPattern = /\\(?:system32|sysnative|syswow64|windowsapps)\\bash\.exe$/i

function isExecutableFile(path: string, platform: NodeJS.Platform) {
  try {
    if (platform !== 'win32') accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
    throw error
  }
}

export function resolveBash(
  command: 'promote' | 'rollback',
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  checkFile: (path: string) => boolean = path => isExecutableFile(path, platform),
): string {
  const pathEnv = env.PATH ?? env.Path ?? ''
  if (platform !== 'win32') {
    for (const dir of pathEnv.split(':')) {
      if (!dir) continue
      const candidate = posix.join(dir, 'bash')
      if (checkFile(candidate)) return candidate
    }
    throw new Error(`Cannot run hitch ${command}: bash was not found in PATH. Install bash and ensure it is available in PATH.`)
  }
  const dirs = pathEnv.split(';').map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(Boolean)
  let sawWslBash = false
  for (const dir of dirs) {
    const candidate = win32.join(dir, 'bash.exe')
    if (!checkFile(candidate)) continue
    if (wslBashPattern.test(candidate)) { sawWslBash = true; continue }
    return candidate
  }
  const candidates: string[] = []
  for (const dir of dirs) {
    const gitExe = win32.join(dir, 'git.exe')
    if (!checkFile(gitExe)) continue
    const gitParent = win32.dirname(dir)
    candidates.push(
      win32.join(gitParent, 'usr', 'bin', 'bash.exe'),
      win32.join(gitParent, 'bin', 'bash.exe'),
      win32.join(win32.dirname(gitParent), 'usr', 'bin', 'bash.exe'),
      win32.join(win32.dirname(gitParent), 'bin', 'bash.exe'),
    )
  }
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LocalAppData ? win32.join(env.LocalAppData, 'Programs') : undefined]) {
    if (!base) continue
    candidates.push(win32.join(base, 'Git', 'usr', 'bin', 'bash.exe'), win32.join(base, 'Git', 'bin', 'bash.exe'))
  }
  for (const candidate of new Set(candidates)) {
    if (!wslBashPattern.test(candidate) && checkFile(candidate)) return candidate
  }
  const wslHint = sawWslBash ? ' (WSL System32\\bash.exe is not supported for local Windows repository scripts)' : ''
  throw new Error(`Cannot run hitch ${command}: a usable Windows Bash (such as Git Bash) was not found${wslHint}. Install Git for Windows (Git Bash) or add a non-WSL bash.exe to PATH.`)
}

function execute(cmd: string, args: string[], cwd: string, timeout: number, promoting = false, env?: NodeJS.ProcessEnv) {
  // Scripts can start builds of their own. Bound the whole process group on POSIX.
  return new Promise<string>((resolve, reject) => {
    const grouped = process.platform !== 'win32'
    const cancelViaStdin = promoting && process.platform === 'win32'
    const baseOptions = { cwd, detached: grouped, ...(env && { env }) }
    const child = cancelViaStdin
      ? spawn(cmd, args, { ...baseOptions, stdio: ['pipe', 'pipe', 'pipe'] })
      : spawn(cmd, args, { ...baseOptions, stdio: ['ignore', 'pipe', 'pipe'] })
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
      child.stdin?.destroy()
      if (code === 0 && !timedOut && size <= 32 * 1024 * 1024) return resolve(Buffer.concat(stdout).toString())
      terminate()
      const message = timedOut ? cmd + ' timed out' : size > 32 * 1024 * 1024 ? cmd + ' output limit exceeded' :
        Buffer.concat(stderr).toString().trim() || cmd + ' exited with ' + (signal ?? code)
      reject(Object.assign(new Error(message), { exitCode: code || 1 }))
    })
    function terminate() {
      if (!child.pid) return
      if (process.platform === 'win32') {
        if (child.exitCode === null && child.signalCode === null) {
          spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }).once('error', () => {})
          try { process.kill(child.pid, 'SIGKILL') }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
        }
        return
      }
      try { process.kill(grouped ? -child.pid : child.pid, 'SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    let grace: NodeJS.Timeout | undefined
    function interrupt() {
      if (!promoting) return terminate()
      if (grace) return
      if (cancelViaStdin) child.stdin?.end('cancel\n')
      else child.kill('SIGTERM')
      grace = setTimeout(terminate, 30000)
    }
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; interrupt() }, timeout)
  })
}

function parseCommand(argv: string[], interactive: boolean) {
  const { values: v, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
    ...sshFlags, ...agentFlags, cwd: { type: 'string' }, help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, url: { type: 'string' },
    token: { type: 'string' }, mode: { type: 'string' }, port: { type: 'string' },
    bot: { type: 'string' }, ready: { type: 'boolean' }, 'auto-review': { type: 'boolean' },
    'no-follow': { type: 'boolean' }, 'after-seq': { type: 'string' }, message: { type: 'string', short: 'm' },
    check: { type: 'boolean' }, yes: { type: 'boolean' }, restart: { type: 'boolean' },
  } })
  if (v.help) return
  let cmd = positionals.shift() ?? (interactive && !v.json ? 'tui' : 'chat')
  if (cmd === 'daemon' || cmd === 'vault' || cmd === 'bot' || (cmd === 'board' && positionals.length))
    cmd += ' ' + (positionals.shift() ?? '')
  if (!Object.hasOwn(usage, cmd)) throw new Error('Unknown command: ' + cmd + ' (see --help)')
  const syntax = usage[cmd as keyof typeof usage]
  const singleArg = ['ask', 'logs', 'diff', 'approve', 'reject', 'vault compile', 'promote', 'bot pause', 'bot resume']
  const count = ['run', 'play', 'board add'].includes(cmd) ? 2 : cmd.startsWith('board ') || singleArg.includes(cmd) ? 1 : 0
  if ((cmd === 'bot add' ? positionals.length < 3 : positionals.length !== count) || positionals.some(arg => !arg.trim()))
    throw new Error('Usage: hitch ' + cmd + ' ' + syntax)
  const contexts = {
    port: ['daemon start'], 'after-seq': ['logs'], 'no-follow': ['logs'], message: ['reject', 'board reject'],
    cwd: ['run', 'play', 'board add'], bot: ['board add'], ready: ['board add'], 'auto-review': ['bot add'],
    check: ['update'], yes: ['update'], restart: ['update'],
  }
  for (const [flag, commands] of Object.entries(contexts))
    if (Object.hasOwn(v, flag) && !commands.includes(cmd)) throw new Error('--' + flag + ' requires ' + commands.join(' or '))
  if (cmd !== 'agent' && Object.keys(agentFlags).some(key => Object.hasOwn(v, key))) throw new Error('Engine flags require agent')
  if (cmd === 'tui' && !interactive) throw new Error("hitch tui requires an interactive TTY (use 'hitch chat' for non-TTY REPL)")
  if (contexts.message.includes(cmd) && !v.message?.trim()) throw new Error(cmd + ' requires -m or --message')
  if (v.cwd !== undefined && cmd !== 'board add') {
    const windows = win32.isAbsolute(v.cwd) && win32.parse(v.cwd).root.length > 1
    if (v.cwd.includes('\0') || (!windows && !posix.isAbsolute(v.cwd))) throw new Error('--cwd must be an absolute path')
  }
  const card = cmd === 'board add' ? BoardCardInputSchema.safeParse({
    title: positionals[0], goal_md: positionals[1], repo_path: v.cwd, bot_id: v.bot ?? null, status: v.ready ? 'todo' : 'backlog',
  }) : undefined
  if (card && !card.success) throw new Error('board add requires an absolute --cwd path and a non-empty --bot ID if supplied')
  const bot = cmd === 'bot add' ? BotInputSchema.safeParse({
    name: positionals[0], role_id: positionals[1], projects: positionals.slice(2),
    instructions: '', enabled: true, auto_review: !!v['auto-review'],
  }) : undefined
  if (bot && !bot.success) throw new Error('bot add requires distinct absolute project paths')
  const target = cmd === 'agent' ? agentTarget(v) : undefined
  const seq = integer(v['after-seq'] ?? '0', 'after-seq', 0, Number.MAX_SAFE_INTEGER)
  const mode = v.mode ?? process.env.HITCH_MODE ?? 'dev'
  if (mode !== 'dev' && mode !== 'prod') throw new Error('Expected --mode dev|prod')
  const defaultPort = defaultServicePort(mode)
  const ssh = sshOptions(v, defaultPort, process.env.HITCH_SSH)
  const port = ssh?.remote ?? integer(v.port ?? process.env.HITCH_PORT ?? String(defaultPort), 'port', 1, 65535)
  const url = v.url ?? process.env.HITCH_DAEMON_URL
  const token = v.token ?? process.env.HITCH_AUTH_TOKEN
  const local = ['daemon start', 'daemon stop', 'doctor', 'promote', 'rollback', 'update'].includes(cmd)
  if (ssh && url !== undefined) throw new Error('--ssh and --url cannot be combined (check HITCH_SSH and HITCH_DAEMON_URL)')
  if (ssh && local) throw new Error(cmd + ' is local only and cannot use --ssh')
  return { v, cmd, mode, port, url, token, ssh, local, positionals, target, seq, creation: card?.data ?? bot?.data }
}

export async function run(argv: string[], root = process.cwd(), input: NodeJS.ReadableStream = process.stdin, output = process.stdout as NodeJS.WriteStream) {
  const command = parseCommand(argv, 'isTTY' in input && input.isTTY === true && output.isTTY === true)
  if (!command) { console.log(help); return 0 }
  const { ssh, url, local, mode, port, token, cmd } = command
  if (ssh) return withSsh(ssh, (endpoint, signal, health) => {
    const target = 'SSH ' + ssh.target + (ssh.sshPort ? ':' + ssh.sshPort : '') + ' · 服务 ' + ssh.remote
    const client = new Client(endpoint, token, undefined, { target, signal })
    return dispatch(command, root, input, output, client, health)
  })
  const server = url === undefined ? resolveServerDir(root) : process.env.HITCH_SERVER_DIR
  const actualPort = server && url === undefined && !local && cmd !== 'daemon status'
    ? await ensureService(server, mode, port, token, command.v.mode !== undefined)
    : port
  const client = new Client(url ?? serviceUrl(actualPort, server ? process.env.HITCH_HOST : '127.0.0.1'), token)
  if (url !== undefined && client.remote && local && cmd !== 'doctor')
    throw new Error(cmd + ' is local only and cannot use a remote URL')
  return dispatch(command, root, input, output, client, undefined, server)
}

async function dispatch({ v, cmd, mode, port, token, positionals, target, seq, url, creation }: NonNullable<ReturnType<typeof parseCommand>>,
  root: string, input: NodeJS.ReadableStream, output: NodeJS.WriteStream, client: Client,
  health?: Record<string, unknown>, serverRoot?: string) {
  const server = serverRoot ?? root
  const disconnected = client.ssh?.signal
  const serviceMode = health?.mode === 'dev' || health?.mode === 'prod' ? health.mode : client.ssh ? '未知' : mode
  function show(value: unknown) {
    if (!v.json && Array.isArray(value)) console.table(value)
    else console.log(!v.json && typeof value === 'string' ? value : JSON.stringify(value, null, v.json ? undefined : 2))
  }
  const [first = '', second] = positionals
  const id = encodeURIComponent(first)
  const getBoard = () => client.request<BoardData>('/api/board')
  const ask = async (text: string, stop = new AbortController()) => {
    const abort = () => stop.abort()
    process.once('SIGINT', abort)
    try {
      const reply = await client.request<PromptReply>('/api/main-agent/prompt', { text }, stop.signal)
      stop.signal.throwIfAborted()
      const answer = promptText(reply)
      show(v.json ? reply : answer)
    } catch (error) {
      if (client.ssh && (client.ssh.signal.aborted || stop.signal.aborted))
        console.error('已中断本地等待，远端请求可能仍在执行。')
      throw error
    } finally { process.off('SIGINT', abort) }
  }
  switch (cmd) {
    case 'doctor': {
      const installed = process.env.HITCH_SERVER_DIR && url === undefined
        ? { mode, port, explicitMode: v.mode !== undefined } : undefined
      const checks = await doctor(server, client, installed)
      show(v.json ? { checks } : checks.map(c => `[${c.status}] ${c.name}: ${c.detail}`).join('\n'))
      return checks.some(c => c.status === 'fail') ? 1 : 0
    }
    case 'update':
      await runUpdate({ serverDir: server, component: (process.env.HITCH_COMPONENT === 'server' ? 'server' : 'cli'),
        check: !!v.check, yes: !!v.yes, restart: !!v.restart, json: !!v.json, input, output })
      break
    case 'agent': {
      const state = target ? await client.setMainAgentRuntime(target) : await client.getMainAgentRuntime()
      show(v.json ? state : [engineSummary(state), ...(state.detectedPresets ?? []).map(item =>
        `${item.preset} · ${item.mode} · ${item.resolvedPath ?? item.reason ?? item.command}`)].join('\n'))
      break
    }
    case 'tui': {
      // Ink suppresses live TTY writes when is-in-ci sees CI at module load time.
      const savedCi = ['CI', 'CONTINUOUS_INTEGRATION'].map(key => [key, Object.hasOwn(process.env, key), process.env[key]] as const)
      for (const [key] of savedCi) delete process.env[key]
      let startTui: (typeof import('./tui.js'))['startTui']
      try { ({ startTui } = await import('./tui.js')) }
      finally {
        for (const [key, existed, value] of savedCi) {
          if (existed) process.env[key] = value
          else delete process.env[key]
        }
      }
      disconnected?.throwIfAborted()
      await startTui(client, serviceMode, input as NodeJS.ReadStream, output)
      break
    }
    case 'chat': {
      const terminal = 'isTTY' in input && input.isTTY === true
      const prompt = client.ssh ? 'hitch [' + serviceMode + '] ' + client.ssh.target + '> ' : 'hitch> '
      const rl = createInterface({ input, output, terminal, prompt, signal: disconnected })
      const stop = new AbortController()
      let closed = false
      rl.once('close', () => { closed = true })
      rl.once('SIGINT', () => { stop.abort(); rl.close() })
      try {
        if (terminal) rl.prompt()
        for await (const line of rl) {
          if (disconnected?.aborted || stop.signal.aborted || ['/exit', '/quit'].includes(line.trim())) break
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
    case 'play': {
      const cwd = v.cwd ?? (server && url === undefined && !client.ssh ? root : undefined)
      show(await client.request('/api/' + (cmd === 'run' ? 'roles' : 'playbooks') + '/' + id + '/run',
        { title: second, goal_md: second, created_by: 'cli', cwd }))
      break
    }
    case 'board': {
      const { cards, bots } = await getBoard()
      const names = new Map(bots.map(bot => [bot.id, bot.name]))
      show(v.json ? cards : cards.map(({ id, title, status, bot_id, repo_path, note }) =>
        ({ id, title, status, bot: bot_id ? names.get(bot_id) ?? bot_id : '自动匹配', repo_path, note })))
      break
    }
    case 'bots': {
      const { bots } = await getBoard()
      show(v.json ? bots : bots.map(({ id, name, role_id, projects, enabled, auto_review }) =>
        ({ id, name, role_id, projects: projects.join(', '), enabled, auto_review })))
      break
    }
    case 'board add':
    case 'bot add':
      show(await client.request(cmd === 'board add' ? '/api/board/cards' : '/api/bots', creation))
      break
    case 'board todo':
    case 'board backlog':
    case 'board review':
    case 'board approve':
    case 'board reject': {
      const card = (await getBoard()).cards.find(item => item.id === first)
      if (!card) throw new Error('Card not found: ' + first)
      const action = cmd.slice('board '.length)
      show(await client.request('/api/board/cards/' + id, { version: card.version, action, note: v.message }))
      break
    }
    case 'bot pause':
    case 'bot resume': {
      const bot = (await getBoard()).bots.find(item => item.id === first)
      if (!bot) throw new Error('Bot not found: ' + first)
      const { id: _, ...config } = bot
      show(await client.request('/api/bots/' + id, { ...config, enabled: cmd === 'bot resume' }))
      break
    }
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
      show(await client.request('/api/approvals/' + id + '/decide', { decided_via: 'cli',
        status: cmd === 'approve' ? 'approved' : 'rejected', decision_note: v.message }))
      break
    case 'logs': {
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
      if (!client.remote && dir && statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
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
    case 'daemon status':
      show(health ? { ...health, localPid: null } : await service(cmd.slice(7), server, mode, port, client, token, !!url))
      break
    case 'promote': {
      const bash = resolveBash('promote')
      const script = join(root, 'scripts/promote.sh')
      const bashScript = process.platform === 'win32' ? script.replaceAll('\\', '/') : script
      const env = process.platform === 'win32' ? { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' } : undefined
      show(await execute(bash, ['-c', promotionShell, 'hitch-promote', bashScript, first], root, 600000, true, env))
      break
    }
    case 'rollback': {
      const bash = resolveBash('rollback')
      const script = join(root, 'scripts', cmd + '.sh')
      if (process.platform === 'win32') {
        const bashScript = script.replaceAll('\\', '/')
        const args = ['-c', 'set -o igncr 2>/dev/null || true\nscript=$1\nshift\nsource "$script"', 'hitch-rollback', bashScript, ...positionals]
        show(await execute(bash, args, root, 600000, false, { ...process.env, MSYS_NO_PATHCONV: '1', MSYS2_ARG_CONV_EXCL: '*' }))
      } else {
        show(await execute(bash, [script, ...positionals], root, 600000))
      }
      break
    }
  }
  return 0
}

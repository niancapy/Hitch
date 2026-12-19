import { execFileSync } from 'node:child_process'
import { cpSync, readdirSync, statSync, symlinkSync, readFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get as httpGet } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai'
import { loadVault } from '@hitch/core-assets'
import { createBlackboard } from '@hitch/core-blackboard'
import { AcpSessionDriver, HerdrSessionDriver, WorktreeManager } from '@hitch/core-drivers'
import { daemonFromEnvironment } from '../src/from-environment.js'
import { createDaemon, DaemonConfigSchema, type HitchDaemon } from '../src/index.js'

let root: string, vaultDir: string, daemon: HitchDaemon, url: string
const headers = { Authorization: 'Bearer offline-fixture' }
const get = (path: string) => fetch(url + path, { headers })
const post = (path: string, input: unknown) => fetch(url + path, { headers, method: 'POST', body: JSON.stringify(input) })
beforeEach(() => {
  root = mkdtempSync(join(realpathSync.native(tmpdir()), 'hitch-daemon-'))
  vaultDir = join(root, 'vault')
  cpSync(fileURLToPath(new URL('../../../vault/', import.meta.url)), vaultDir, { recursive: true, filter: p => basename(p) !== '.git' })
})
function writePlaybook() {
  mkdirSync(join(vaultDir, 'playbooks'), { recursive: true })
  writeFileSync(join(vaultDir, 'playbooks/dev.yaml'), JSON.stringify({ id: 'dev', name: 'Develop', initial_stage: 'plan',
    stages: [{ kind: 'role', id: 'plan', role_id: 'coder', transitions: { ready_for_next: 'gate' } },
      { kind: 'approval_gate', id: 'gate', action_summary: 'Review', on_reject: 'plan', on_approve: 'completed' }] }))
}
afterEach(async () => {
  vi.unstubAllEnvs()
  try { await daemon?.close() } finally { rmSync(root, { recursive: true, force: true }) }
})
const config = () => ({ repoRoot: root, vaultDir, port: 0, authToken: 'offline-fixture' })

it('serves role chats, steer, queue, approval attention and isolated task promotion', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 10000, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture')
  const mock = fileURLToPath(new URL('../../main-agent/test/mock-chat.mjs', import.meta.url))
  writeFileSync(join(vaultDir, 'acps.yaml'), JSON.stringify({ version: '1', providers: { local: { label: 'Local', command: 'node', args: [mock] } } }))
  daemon = createDaemon({ config: config(), env: { PATH: process.env.PATH },
    driverFactory: () => new AcpSessionDriver({ command: process.execPath, args: [mock] }) })
  url = (await daemon.start()).url
  const api = '/api/main-agent/sessions'
  expect((await fetch(url + api)).status).toBe(401)
  for (const input of [{ cwd: join(root, 'missing') }, { roleId: 'absent' }, { command: 'cmd' }, { cliPreset: 'unregistered' }]) {
    expect((await post(api, input)).status).toBe(400)
  }
  const coder = await (await post(api, { roleId: 'coder', cwd: vaultDir })).json()
  expect(coder).toMatchObject({ cwd: vaultDir, role_id: 'coder' })
  const project = join(root, 'other project')
  const cwd = join(project, 'src')
  mkdirSync(cwd, { recursive: true })
  git('-C', project, 'init', '-b', 'main')
  git('-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'other')
  const { id } = await (await post(api, { cliPreset: 'local', cwd })).json()
  const path = `${api}/${id}`
  const detail = async () => (await get(path)).json()
  const first = post(path + '/prompt', { text: 'wait' })
  await vi.waitFor(async () => expect(await (await get('/api/events')).text()).toContain('partial'))
  expect(await (await post('/api/main-agent/prompt', { sessionId: id, text: 'after' })).json()).toMatchObject({ position: 1 })
  expect((await post(path + '/prompt', { text: 'now', mode: 'steer' })).status).toBe(202)
  expect(await (await first).json()).toMatchObject({ interrupted: true })
  await vi.waitFor(async () => expect((await detail()).messages).toHaveLength(6))
  const history = (await detail()).messages
  const latest = await (await get(path + '?limit=3')).json()
  expect(latest).toMatchObject({ messages: history.slice(3), hasMore: true })
  expect(await (await get(path + '?limit=3&before=' + latest.messages[0].id)).json())
    .toMatchObject({ messages: history.slice(0, 3), hasMore: false })
  expect((await get(path + '?limit=0')).status).toBe(400)
  expect((await get(path + '?limit=3&before=missing')).status).toBe(400)
  const tools = post(path + '/prompt', { text: 'tools' })
  await vi.waitFor(async () => expect((await detail()).session.attention_state).toBe('blocked'))
  const [approval] = await (await get('/api/approvals')).json()
  expect(approval.sessionId).toBe(id)
  await post(`/api/approvals/${approval.id}/decide`, { status: 'rejected' })
  await tools
  expect((await detail()).session.attention_state).toBe('done')
  expect(await (await post(path + '/read', {})).json()).toMatchObject({ attention_state: 'idle', unread_count: 0 })
  const events: { event_type: string; payload_json: string }[] = await (await get('/api/events')).json()
  expect(events.filter(event => event.event_type === 'chat_session_attention_changed')
    .map(event => JSON.parse(event.payload_json)).filter(event => event.sessionId === id)
    .map(event => event.attention_state).slice(-4)).toEqual(['blocked', 'working', 'done', 'idle'])
  expect((await post(path + '/config', { modeId: 'edit' })).status).toBe(200)
  const promoted = await post(path + '/promote', { goalOverride: '@coder implement' })
  expect(promoted.status).toBe(202)
  const { taskId } = await promoted.json()
  await vi.waitFor(async () => expect((await (await get('/api/tasks/' + taskId)).json()).task).toMatchObject({
    repo_path: project, worktree_path: join(project, '.runtime/worktrees', taskId),
  }), { timeout: 5000 })
  expect(git('-C', join(project, '.runtime/worktrees', taskId), 'log', '-1', '--format=%s').toString().trim()).toBe('other')
  expect((await detail()).session.promoted_task_id).toBe(taskId)
  expect((await fetch(url + path, { headers, method: 'DELETE' })).status).toBe(200)
  expect((await get(path)).status).toBe(404)
}, 15000)

it('serves health with the stock vault on an ephemeral port', async () => {
  const paths = { repoRoot: root, vaultDir }
  const board = createBlackboard(join(root, 'injected.sqlite'))
  const close = vi.spyOn(board, 'close')
  expect(() => createDaemon({ board, config: { ...paths, playbooksDir: join(vaultDir, 'missing') } })).toThrow(/ENOENT/)
  expect(close).toHaveBeenCalledOnce()
  daemon = createDaemon({ config: { ...paths, port: 0 } })
  url = (await daemon.start()).url
  expect(await (await get('/health')).json()).toMatchObject({ status: 'ok' })
  writePlaybook()
  writeFileSync(join(vaultDir, 'playbooks/dev.yaml'), 'invalid: [')
  expect(() => createDaemon({ config: paths })).toThrow()
})
it('serves health, validates HTTP inputs and registers nodes', async () => {
  const defaults = { repoRoot: root, vaultDir }
  expect(DaemonConfigSchema.parse(defaults).port).toBe(7421)
  expect(DaemonConfigSchema.parse({ ...defaults, mode: 'prod' }).port).toBe(7420)
  daemon = createDaemon({ config: config(), env: { PATH: '' } })
  const address = await daemon.start()
  url = address.url
  const health = await (await fetch(url + '/health')).json()
  expect(health).toMatchObject({ status: 'ok', mode: 'dev', port: address.port, instanceId: expect.stringMatching(/^[0-9a-f-]{36}$/) })
  expect((await (await get('/health')).json()).instanceId).toBe(health.instanceId)
  expect((await fetch(url + '/api/tasks')).status).toBe(401)
  expect((await get('/api/tasks')).status).toBe(200)
  expect((await get('/api/tasks/absent')).status).toBe(404)
  expect((await post('/api/tasks', {})).status).toBe(405)
  expect((await post('/api/main-agent/prompt', { text: 'hello' })).status).toBe(503)
  expect((await post('/api/nodes/register', { id: 'x' })).status).toBe(400)
  expect((await post('/api/main-agent/prompt', { text: 'x'.repeat(1024 * 1024) })).status).toBe(413)
  expect((await get('/api/events?afterSeq=-1')).status).toBe(400)
  const worker = '办公机%41'
  expect((await post('/api/nodes/register', { id: worker, tags: ['remote'] })).status).toBe(200)
  expect(await (await post('/api/nodes/' + encodeURIComponent(worker) + '/heartbeat', { activeRuns: 1 })).json()).toMatchObject({ activeRuns: 1 })
  expect(await (await get('/api/nodes')).json()).toMatchObject([{ id: 'local' }, { id: worker, activeRuns: 1, status: 'online' }])
  expect((await post('/api/nodes/%xx/heartbeat', {})).status).toBe(400)
})
it('resumes SSE and tails external writes once in SQLite order', async () => {
  const board = createBlackboard(join(root, 'board.sqlite'))
  daemon = createDaemon({ config: config(), board, env: { PATH: '' } })
  url = (await daemon.start()).url
  const append = () => board.events.append({ event_type: 'tick', payload_json: '{}' })
  append(); append(); append()
  const stream = await fetch(url + '/api/events/stream?afterSeq=1', { headers: { ...headers, 'Last-Event-ID': '2' } })
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  append()
  let data = ''
  while (!data.includes('id: 4')) data += (await reader.read()).value
  expect([...data.matchAll(/^id: (\d+)/gm)].map(m => m[1])).toEqual(['3', '4'])
  expect(await (await get('/api/events?afterSeq=3&limit=1')).json()).toMatchObject([{ seq: 4 }])
  await Promise.all([daemon.close(), daemon.close()])
  expect((await reader.read()).done).toBe(true)
  await expect(get('/health')).rejects.toThrow()
})
it('dispatches a Pi tool turn, revises the plan and records both ACP runs', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 10000, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture')
  const vault = loadVault(vaultDir)
  writePlaybook()
  const coder = vault.roles.get('coder')!
  coder.mcps = [{ id: '_hitch_blackboard', required: true }]
  const faux = createFauxCore({})
  const dispatch = fauxAssistantMessage(fauxToolCall('squad_dispatch_playbook', { playbookId: 'dev', title: 'Build', goalMd: 'Ship' }),
    { stopReason: 'toolUse' })
  faux.setResponses([dispatch, fauxAssistantMessage('Declined'), dispatch, fauxAssistantMessage('Scheduled')])
  daemon = createDaemon({ config: config(), vault, model: faux.getModel(), streamFn: faux.streamSimple,
    driverFactory: () => new AcpSessionDriver({ command: process.execPath,
      args: [fileURLToPath(new URL('../../core-orchestrator/test/mock-acp.mjs', import.meta.url))] }) })
  url = (await daemon.start()).url
  for (const status of ['rejected', 'approved']) {
    const prompt = post('/api/main-agent/prompt', { text: 'Dispatch' })
    const pending = await vi.waitFor(async () => {
      const [row] = await (await get('/api/approvals')).json()
      expect(row).toMatchObject({ source: 'main_agent_tool', task_id: null, action_summary: 'squad:dispatch_playbook' })
      return row
    })
    expect((await post("/api/main-agent/runtime", {driver:"acp",cliPreset:"codex"})).status).toBe(409)
    expect((await post('/api/main-agent/runtime/detect', { autoConnect: true })).status).toBe(409)
    expect(await (await get('/api/tasks')).json()).toHaveLength(0)
    expect((await post('/api/approvals/' + pending.id + '/decide', { status })).status).toBe(200)
    expect(await (await prompt).json()).toEqual({ text: status === 'approved' ? 'Scheduled' : 'Declined' })
    expect(await (await get('/api/tasks')).json()).toHaveLength(status === 'approved' ? 1 : 0)
    const events: { event_type: string; payload_json: string }[] = await (await get('/api/events')).json()
    expect(events.filter(e => JSON.parse(e.payload_json).approval_id === pending.id).map(e => e.event_type))
      .toEqual(['approval_requested', 'approval_decided'])
  }
  const [task] = await (await get('/api/tasks')).json()
  expect(task).toMatchObject({ created_by: 'main-agent', playbook_id: 'dev' })
  for (const status of ['rejected', 'approved']) {
    const approval = await vi.waitFor(async () => {
      const [pending] = await (await get('/api/approvals')).json()
      expect(pending?.task_id).toBe(task.id)
      return pending
    }, { timeout: 8000 })
    const path = '/api/approvals/' + approval.id + '/decide'
    expect((await post(path, { status, decision_note: 'add tests' })).status).toBe(200)
    expect((await post(path, { status })).status).toBe(409)
  }
  await vi.waitFor(async () => {
    const detail = await (await get('/api/tasks/' + task.id)).json()
    expect(detail.task.status).toBe('completed')
    expect(detail.runs).toMatchObject([{ status: 'succeeded' }, { status: 'succeeded' }])
    expect(detail.artifacts.map((a: { version: number }) => a.version).sort()).toEqual([1, 2])
  })
  expect(await (await get('/api/playbooks')).json()).toContainEqual({ id: 'dev', name: 'Develop' })
  expect((await post('/api/playbooks/dev/run', { title: 'Second', goal_md: 'Ship' })).status).toBe(202)
}, 20000)

it('validates and dispatches single-role tasks through the scheduler', async () => {
  daemon = createDaemon({ config: config() })
  url = (await daemon.start()).url
  const sessions = '/api/main-agent/sessions'
  const chat = await (await post(sessions, { roleId: 'coder' })).json()
  expect((await post(sessions + '/' + chat.id + '/promote', {})).status).toBe(400)
  expect(await (await get('/api/tasks')).json()).toEqual([])
  const goal = { title: 'Review', goal_md: 'Review changes' }
  expect((await post('/api/roles/coder/run', {})).status).toBe(400)
  expect((await post('/api/roles/missing/run', goal)).status).toBe(404)
  expect((await post('/api/roles/main/run', goal)).status).toBe(400)
  const response = await post('/api/roles/coder/run', goal)
  expect(response.status).toBe(202)
  const { taskId } = await response.json()
  expect(await (await get('/api/tasks/' + taskId)).json()).toMatchObject({
    task: { title: 'Review', playbook_id: 'role-coder' },
  })
})

it('asks for a project before queuing a worktree task in the installed default workspace', async () => {
  daemon = createDaemon({ config: config(), env: { HITCH_SERVER_DIR: join(root, 'server') } })
  url = (await daemon.start()).url
  for (const path of ['/api/roles/coder/run', '/api/playbooks/quick-review/run']) {
    const response = await post(path, { title: 'Review', goal_md: 'Review changes' })
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('--cwd')
  }
  expect(await (await get('/api/tasks')).json()).toEqual([])
})

it.each(['/api/roles/coder/run', '/api/playbooks/dev/run'])('resolves the optional project directory before dispatching %s', async path => {
  const project = join(root, 'user project')
  const cwd = join(project, 'src')
  mkdirSync(cwd, { recursive: true })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, timeout: 10000, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture')
  writePlaybook()
  daemon = createDaemon({ config: config(), driverFactory: () => new AcpSessionDriver({ command: process.execPath,
    args: [fileURLToPath(new URL('../../core-orchestrator/test/mock-acp.mjs', import.meta.url))] }) })
  url = (await daemon.start()).url
  const goal = { title: 'Review', goal_md: 'Review changes' }
  const invalid = ['', '.', null, root, join(project, 'missing')]
  if (process.platform === 'win32') invalid.push(cwd.slice(2))
  for (const cwd of invalid) expect((await post(path, { ...goal, cwd })).status).toBe(400)
  expect((await post(path, { ...goal, repo_path: project })).status).toBe(400)
  expect(await (await get('/api/tasks')).json()).toEqual([])

  const response = await post(path, { ...goal, cwd })
  expect(response.status).toBe(202)
  const { taskId } = await response.json()
  await vi.waitFor(async () => expect((await (await get('/api/tasks/' + taskId)).json()).task).toMatchObject({
    repo_path: project, worktree_path: join(project, '.runtime/worktrees', taskId),
  }), { timeout: 5000 })

  const legacy = await post(path, goal)
  expect(legacy.status).toBe(202)
  const { taskId: legacyId } = await legacy.json()
  expect((await (await get('/api/tasks/' + legacyId)).json()).task.repo_path).toBe(root)
}, 15000)

it('checks current files and previews compiled assets without resolving or returning secrets', async () => {
  const registryPath = join(vaultDir, 'mcps.yaml')
  writeFileSync(registryPath, readFileSync(registryPath, 'utf8').replace('http://127.0.0.1:8787/mcp',
    'https://preview-user:preview-password@notes.invalid/mcp?sig=preview-signature#private-fragment'))
  const secretProvider = { get: vi.fn(() => 'offline-canary') }
  daemon = createDaemon({ config: config(), secretProvider })
  url = (await daemon.start()).url
  expect(await (await get('/api/vault/check')).json()).toEqual({ ok: true, errors: [] })
  expect((await post('/api/vault/compile', {})).status).toBe(400)
  expect((await post('/api/vault/compile', { role: 'missing' })).status).toBe(404)
  const preview = await (await post('/api/vault/compile', { role: 'main' })).json()
  expect(preview.snapshot.mcpServers.github.env.GITHUB_PERSONAL_ACCESS_TOKEN).toBe('[REDACTED]')
  expect(preview.snapshot.mcpServers['personal-notes'].headers.Authorization).toBe('[REDACTED]')
  expect(preview.snapshot.mcpServers['personal-notes'].url).toBe('https://notes.invalid')
  expect(JSON.stringify(preview)).not.toMatch(/preview-user|preview-password|preview-signature|private-fragment|offline-canary|secret:\/\//)
  expect(secretProvider.get).not.toHaveBeenCalled()
  writePlaybook()
  writeFileSync(join(vaultDir, 'playbooks/dev.yaml'), 'invalid: [')
  expect(await (await get('/api/vault/check')).json()).toMatchObject({ ok: false, errors: [expect.any(Object)] })
})

it('passes repository rules from the daemon entry into role compilation', async () => {
  writeFileSync(join(root, 'AGENTS.md'), 'fixture repository instruction')
  daemon = daemonFromEnvironment(root, { HITCH_PORT: '0' })
  url = (await daemon.start()).url
  const preview = await (await post('/api/vault/compile', { role: 'coder' })).json()
  expect(preview.snapshot.systemPrompt).toContain('fixture repository instruction')
})

it('dispatches a role whose ID contains a dot without changing its stage binding', async () => {
  const roles = join(vaultDir, 'roles')
  writeFileSync(join(roles, 'code.review.yaml'), readFileSync(join(roles, 'coder.yaml'), 'utf8').replace('id: "coder"', 'id: "code.review"'))
  daemon = createDaemon({ config: config() })
  url = (await daemon.start()).url
  const res = await post('/api/roles/code.review/run', { title: 'Review', goal_md: 'Inspect' })
  expect(res.status).toBe(202)
  const { taskId } = await res.json()
  const { task } = await (await get('/api/tasks/' + taskId)).json()
  expect(task.playbook_id).toMatch(/^[a-zA-Z0-9_-]+$/)
  expect(task.assigned_role_id).toBe('code.review')
})

it('offers attach only during a running, explicitly selected local terminal', async () => {
  writeFileSync(join(vaultDir, 'acps.yaml'), JSON.stringify({ version: '1', providers: {
    local: { label: 'Local', command: 'missing-agent', fallback: { command: 'node' } },
  } }))
  daemon = createDaemon({ config: config(), env: { PATH: process.env.PATH, HITCH_HERDR_COMMAND: process.execPath, HITCH_ENABLE_WINDOWS_HERDR: '1' } })
  url = (await daemon.start()).url
  const api = '/api/main-agent/sessions'
  expect((await post(api, { herdr: true, cliPreset: 'dsh' })).status).toBe(400)
  const { id } = await (await post(api, { herdr: true, cliPreset: 'local' })).json()
  const path = api + '/' + id
  const detail = async () => (await get(path)).json()
  const terminal = HerdrSessionDriver.prototype
  const open = vi.spyOn(terminal, 'createSession').mockResolvedValue('hitch-' + id)
  const send = vi.spyOn(terminal, 'send').mockResolvedValue()
  const read = vi.spyOn(terminal, 'read').mockResolvedValue('ok')
  const status = vi.spyOn(terminal, 'status').mockResolvedValue('working')
  try {
    const reply = post(path + '/prompt', { text: 'hello' })
    await vi.waitFor(async () => expect((await detail()).attachCommand).toBe('hc attach hitch-' + id))
    status.mockResolvedValue('done')
    expect((await reply).status).toBe(200)
    expect((await detail()).attachCommand).toBeUndefined()
  } finally { open.mockRestore(); send.mockRestore(); read.mockRestore(); status.mockRestore() }
})

it('keeps local gates and queued work across restarts, closing interrupted permission requests', async () => {
  writePlaybook()
  const file = join(root, '.runtime/blackboard.sqlite')
  const board = createBlackboard(file)
  const goal = { title: 'restart', goal_md: 'check', created_by: 'test', playbook_id: 'dev' }
  const queued = board.tasks.create({ ...goal, current_stage: 'gate' })
  const waiting = board.tasks.create({ ...goal, current_stage: 'gate', status: 'awaiting_approval' })
  const gate = board.approvals.createPending({ task_id: waiting.id, source: 'playbook_gate',
    action_summary: 'Review', payload_json: JSON.stringify({ stage: 'gate' }) })
  const invalid = board.tasks.create({ ...goal, current_stage: 'gate', status: 'awaiting_approval' })
  const stale = board.approvals.createPending({ task_id: invalid.id, source: 'playbook_gate',
    action_summary: 'Unknown stage', payload_json: 'null' })
  const interrupted = board.tasks.create({ ...goal, current_stage: 'plan', status: 'awaiting_approval' })
  const run = board.runs.start({ task_id: interrupted.id, role_id: 'coder', node_id: 'local',
    driver_type: 'acp', compiled_config_hash: 'fixture' })
  board.runs.update(run.id, { status: 'paused' })
  const permission = board.approvals.createPending({ task_id: interrupted.id, run_id: run.id,
    source: 'acp_permission', action_summary: 'Edit', payload_json: '{}' })
  board.close()
  for (let start = 0; start < 2; start++) {
    daemon = createDaemon({ config: { ...config(), maxConcurrentPlaybooks: 1 } })
    url = (await daemon.start()).url
    expect(await (await get('/api/approvals')).json()).toEqual([gate])
    expect(await (await get('/health')).json()).toMatchObject({ scheduler: { active: 1, queued: 1 } })
    if (!start) await daemon.close()
  }
  expect(await (await get('/api/tasks/' + interrupted.id)).json()).toMatchObject({
    task: { status: 'failed' }, runs: [{ status: 'aborted' }] })
  const approve = (id: string) => post('/api/approvals/' + id + '/decide', { status: 'approved' })
  expect((await approve(permission.id)).status).toBe(409)
  expect((await approve(stale.id)).status).toBe(409)
  expect(await (await get('/api/tasks/' + invalid.id)).json()).toMatchObject({ task: { status: 'failed' } })
  expect((await approve(gate.id)).status).toBe(200)
  expect(await (await get('/api/tasks/' + waiting.id)).json()).toMatchObject({ task: { status: 'completed' },
    timeline: [{ event_type: 'approval_decided' }, { event_type: 'stage_transition' }] })
  expect(await (await get('/api/approvals')).json()).toMatchObject([{ task_id: queued.id }])
})

it('only reclaims expired, clean terminal task trees and audits each removal', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 10000, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'fixture')
  const board = createBlackboard(join(root, 'test.sqlite'))
  daemon = createDaemon({ config: config(), board })
  const manager = new WorktreeManager()
  const tasks = new Map<string, string>()
  const project = join(root, 'secondary')
  mkdirSync(project)
  git('-C', project, 'init', '-b', 'main')
  git('-C', project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'project')
  for (const status of ['running', 'completed', 'failed', 'cancelled'] as const) {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 80 * 3600000)
    const repoRoot = status === 'completed' ? project : root
    const task = board.tasks.create({ title: status, status, goal_md: 'work', created_by: 'test', repo_path: repoRoot })
    const tree = await manager.createWorktree({ repoRoot, taskId: task.id })
    board.tasks.update(task.id, { worktree_path: tree.worktreePath })
    clock.mockRestore()
    if (status === 'cancelled') writeFileSync(join(tree.worktreePath, 'local'), 'keep')
    tasks.set(status, task.id)
  }
  const recent = board.tasks.create({ title: 'new', status: 'completed', goal_md: 'work', created_by: 'test' })
  await manager.createWorktree({ repoRoot: root, taskId: recent.id })
  await manager.createWorktree({ repoRoot: root, taskId: 'untracked' })
  await daemon.start()
  expect(readdirSync(join(root, '.runtime/worktrees')).sort()).toEqual([tasks.get('running'), tasks.get('failed'), tasks.get('cancelled'), recent.id, 'untracked'].sort())
  expect(readdirSync(join(project, '.runtime/worktrees'))).toEqual([])
  expect(board.events.listAfterSeq({ afterSeq: 0 }).filter(event => event.event_type === 'worktree_gc_cleaned')).toMatchObject([{ task_id: tasks.get('completed') }])
}, 20000)

it('reports two runtime inventories and waits for the preferred worker to reconnect', async () => {
  daemon = createDaemon({ config: { ...config(), nodeHeartbeatTimeoutMs: 10000 } })
  url = (await daemon.start()).url
  const base = '/api/nodes'
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now())
  try {
    for (const [id, platform, preset] of [['mac-studio', 'darwin', 'codex'], ['linux-box', 'linux', 'dsh']] as const) {
      const response = await post(base + '/register', { id, tags: [platform], platform, herdrAvailable: platform === 'linux',
        detectedPresets: [{ preset, mode: 'acp', command: preset, args: [], resolvedPath: '/bin/' + preset, available: true, source: 'default' }],
        workload: { activeRuns: Number(platform === 'darwin'), queuedRuns: 1 } })
      expect(response.status).toBe(200)
    }
    expect(await (await get(base)).json()).toMatchObject([{ availability: 'online' },
      { id: 'mac-studio', workload: 'working', detectedPresets: [{ preset: 'codex' }] },
      { id: 'linux-box', workload: 'queued', herdrAvailable: true, detectedPresets: [{ preset: 'dsh' }] }])
    clock.mockReturnValue(Date.now() + 11000)
    await post(base + '/linux-box/heartbeat', { workload: { activeRuns: 0, queuedRuns: 0 } })
    expect(await (await get(base)).json()).toMatchObject([{}, { availability: 'offline' }, { availability: 'online', workload: 'idle' }])
    const { jobId } = await (await post(base + '/jobs', { roleId: 'coder', goal_md: 'compile', nodeSelector: { preferred_tags: ['darwin'], fallback_any: true } })).json()
    expect(await (await post(base + '/linux-box/jobs/claim', {})).json()).toEqual({ job: null })
    expect(await (await get(base + '/jobs/' + jobId)).json()).toMatchObject({ status: 'queued' })
    await post(base + '/mac-studio/heartbeat', { activeRuns: 0 })
    expect(await (await post(base + '/mac-studio/jobs/claim', {})).json()).toMatchObject({ job: { jobId } })
  } finally { clock.mockRestore() }
})

it('dispatches tagged jobs, enforces active leases and publishes remote results', async () => {
  daemon = createDaemon({ config: config() })
  url = (await daemon.start()).url
  const base = '/api/nodes'
  const claim = async (id: string) => (await post(base + '/' + id + '/jobs/claim', {})).json()
  for (const id of ['cpu', 'gpu']) await post(base + '/register', { id, tags: [id] })
  const payload = { roleId: 'coder', goal_md: 'Compile', nodeSelector: { preferred_tags: ['gpu'], fallback_any: false } }
  const { taskId, jobId } = await (await post(base + '/jobs', payload)).json()
  const endpoint = (node: string, action: string) => base + '/' + node + '/jobs/' + jobId + '/' + action
  expect((await post(endpoint('gpu', 'complete'), {})).status).toBe(409)
  expect(await claim('cpu')).toEqual({ job: null })
  expect(await claim('gpu')).toMatchObject({ job: { taskId, jobId } })
  await post(base + '/jobs', payload)
  expect(await claim('gpu')).toEqual({ job: null })
  const item = { type: 'driver_update', payload: { text: 'hello' } }
  expect((await post(endpoint('cpu', 'events'), item)).status).toBe(403)
  expect((await post(endpoint('cpu', 'complete'), { status: 'failed' })).status).toBe(403)
  expect((await post(endpoint('missing', 'events'), item)).status).toBe(404)
  expect((await post(base + '/gpu/jobs/missing/complete', {})).status).toBe(404)
  expect((await fetch(url + endpoint('gpu', 'events'), { method: 'POST' })).status).toBe(401)
  const stream = await get('/api/events/stream?taskId=' + taskId)
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  try {
    expect((await post(endpoint('gpu', 'events'), item)).status).toBe(200)
    let data = ''
    while (!data.includes('event: driver_update')) data += (await reader.read()).value
    expect(data).toContain('hello')
  } finally { await reader.cancel() }
  expect((await post(endpoint('gpu', 'complete'), { status: 'succeeded', diffSummary: 'file.ts', costUsd: 0.25 })).status).toBe(200)
  expect((await post(endpoint('gpu', 'complete'), { status: 'failed' })).status).toBe(409)
  expect(await (await get('/api/tasks/' + taskId)).json()).toMatchObject({ task: { status: 'completed' },
    runs: [{ status: 'succeeded', cost_usd: 0.25 }], artifacts: [{ kind: 'diff_summary', content_md: 'file.ts' }] })
  const next = await claim('gpu')
  expect((await post(base + '/gpu/unregister', {})).status).toBe(200)
  expect(await (await get('/api/tasks/' + next.job.taskId)).json()).toMatchObject({ runs: [{ status: 'failed' }] })
})

it('expires an abandoned lease without waiting for another worker request', async () => {
  daemon = createDaemon({ config: { ...config(), nodeHeartbeatTimeoutMs: 100 } })
  url = (await daemon.start()).url
  await post('/api/nodes/jobs', { roleId: 'coder', goal_md: 'Example' })
  await post('/api/nodes/register', { id: 'worker', tags: [] })
  const { job } = await (await post('/api/nodes/worker/jobs/claim', {})).json()
  await vi.waitFor(async () => expect(await (await get('/api/tasks/' + job.taskId)).json()).toMatchObject({
    task: { status: 'failed' }, runs: [{ error_summary: 'Node offline' }] }))
})

it.each(['shutdown', 'interrupted'])('recovers claimed and queued jobs after %s', async mode => {
  const start = async (runtimeDir: string) => {
    daemon = createDaemon({ config: { ...config(), runtimeDir }, repoRulesMd: 'Remote repository rules' })
    url = (await daemon.start()).url
    await post('/api/nodes/register', { id: 'worker', tags: [] })
  }
  const live = join(root, 'live'), backup = join(root, 'checkpoint')
  await start(live)
  const enqueue = async (prompt: string) => (await post('/api/nodes/jobs', { roleId: 'coder', goal_md: 'Build', prompt })).json()
  const a = await enqueue('first'), b = await enqueue('next')
  const claim = async () => (await post('/api/nodes/worker/jobs/claim', {})).json()
  const first = (await claim()).job
  expect(first.jobId).toBe(a.jobId)
  const snapshot = JSON.parse(readFileSync(join(live, 'snapshots', first.compiledConfigHash + '.json'), 'utf8'))
  expect(snapshot.systemPrompt).toContain('Remote repository rules')
  // No writes occur while copying the database and its WAL. Reopen exactly the pre-shutdown state.
  if (mode === 'interrupted') cpSync(live, backup, { recursive: true })
  await daemon.close()
  await start(mode === 'interrupted' ? backup : live)
  expect(await (await get('/api/nodes/jobs/' + a.jobId)).json()).toMatchObject({ status: 'failed',
    errorSummary: mode === 'interrupted' ? 'Daemon restarted before completion' : 'Daemon shut down' })
  expect(await (await get('/api/tasks/' + a.taskId)).json()).toMatchObject({
    task: { status: 'failed' }, runs: [{ status: 'failed', cost_usd: null }] })
  expect((await post('/api/nodes/worker/jobs/' + a.jobId + '/complete', { status: 'succeeded' })).status).toBe(409)
  expect(await claim()).toMatchObject({ job: { jobId: b.jobId, taskId: b.taskId, prompt: 'next' } })
  expect((await post('/api/nodes/worker/jobs/' + b.jobId + '/events', {
    type: 'cost_warning', payload: { message: 'Usage update has no USD cost' },
  })).status).toBe(200)
  expect((await post('/api/nodes/worker/jobs/' + b.jobId + '/complete', { status: 'succeeded' })).status).toBe(200)
  expect(await (await get('/api/tasks/' + b.taskId)).json()).toMatchObject({ runs: [{ status: 'succeeded', cost_usd: null }] })
})

it('reconciles a lost claim response and releases capacity on the next heartbeat', async () => {
  daemon = createDaemon({ config: config() })
  url = (await daemon.start()).url
  await post('/api/nodes/register', { id: 'worker', tags: [] })
  const enqueue = async () => (await post('/api/nodes/jobs', { roleId: 'coder', goal_md: 'Build' })).json()
  const first = await enqueue(), second = await enqueue()
  const claim = () => post('/api/nodes/worker/jobs/claim', {})
  // Discard the claim body as a worker that lost its response would.
  await (await claim()).body!.cancel()
  await post('/api/nodes/worker/heartbeat', { activeRuns: 0 })
  expect(await (await claim()).json()).toEqual({ job: null })
  await post('/api/nodes/worker/heartbeat', { activeRuns: 0, activeJobIds: [] })
  expect(await (await get('/api/nodes/jobs/' + first.jobId)).json()).toMatchObject({ status: 'failed', errorSummary: 'Lease lost on worker' })
  expect(await (await claim()).json()).toMatchObject({ job: { jobId: second.jobId } })
})

it('rejects a queued local playbook task submitted for remote execution', async () => {
  const board = createBlackboard(join(root, 'board.sqlite'))
  const task = board.tasks.create({ title: 'Local', goal_md: 'Build', created_by: 'api', playbook_id: 'dev' })
  daemon = createDaemon({ board, config: config() })
  url = (await daemon.start()).url
  expect((await post('/api/nodes/jobs', { taskId: task.id, roleId: 'coder' })).status).toBe(409)
})

it('binds daemon and scoped Blackboard MCP on the configured host', async () => {
  vi.stubEnv('no_proxy', '127.0.0.2')
  daemon = daemonFromEnvironment(root, { HITCH_HOST: '127.0.0.2', HITCH_PORT: '0' })
  const address = await daemon.start()
  url = address.url
  expect(address.host).toBe('127.0.0.2')
  await post('/api/nodes/register', { id: 'worker', tags: [] })
  await post('/api/nodes/jobs', { roleId: 'coder', goal_md: 'Build' })
  const { job } = await (await post('/api/nodes/worker/jobs/claim', {})).json()
  const response = await fetch('http://127.0.0.2:' + job.blackboard.port + '/mcp')
  expect(response.status).toBe(401)
})

it.each(['running', 'completed'] as const)('recovers a finished Run when its Task is %s and completion event is missing', async state => {
  const live = join(root, 'live'), backup = join(root, 'backup')
  const board = createBlackboard(join(live, 'blackboard.sqlite'))
  daemon = createDaemon({ config: { ...config(), runtimeDir: live }, board })
  url = (await daemon.start()).url
  const { jobId, taskId } = await (await post('/api/nodes/jobs', { roleId: 'coder', goal_md: 'Build' })).json()
  await post('/api/nodes/register', { id: 'worker', tags: [] })
  await post('/api/nodes/worker/jobs/claim', {})
  const [run] = board.runs.listByTask(taskId)
  const finished = board.runs.finish(run!.id, { status: 'succeeded', cost_usd: 0.25 })
  if (state === 'completed') board.tasks.updateStatus(taskId, state)
  cpSync(live, backup, { recursive: true })
  await daemon.close()
  daemon = createDaemon({ config: { ...config(), runtimeDir: backup } })
  url = (await daemon.start()).url
  expect(await (await get('/api/tasks/' + taskId)).json()).toMatchObject({ task: { status: 'completed' }, runs: [finished] })
  expect(await (await get('/api/nodes/jobs/' + jobId)).json()).toMatchObject({ jobId, taskId, status: 'succeeded', costUsd: 0.25 })
})

it('routes a node named jobs by method and persists a bounded large summary', async () => {
  daemon = createDaemon({ config: config() })
  url = (await daemon.start()).url
  expect((await post('/api/nodes/register', { id: 'jobs', tags: [] })).status).toBe(200)
  expect((await post('/api/nodes/jobs/heartbeat', { activeRuns: 0 })).status).toBe(200)
  const { jobId, taskId } = await (await post('/api/nodes/jobs', { roleId: 'coder', goal_md: 'Build' })).json()
  expect(await (await post('/api/nodes/jobs/jobs/claim', {})).json()).toMatchObject({ job: { jobId } })
  const diffSummary = '文'.repeat(31985) + '... (truncated)'
  expect((await post('/api/nodes/jobs/jobs/' + jobId + '/complete', { status: 'succeeded', diffSummary })).status).toBe(200)
  expect(await (await get('/api/tasks/' + taskId)).json()).toMatchObject({ artifacts: [{ kind: 'diff_summary', content_md: diffSummary }] })
  expect(await (await get('/api/nodes/jobs/' + jobId)).json()).toMatchObject({ jobId, status: 'succeeded' })
  expect((await post('/api/nodes/jobs/' + jobId, {})).status).toBe(405)
  expect((await post('/api/nodes/jobs/unregister', {})).status).toBe(200)
})

it('exposes authenticated reflector run and report listing routes end to end', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 10000, encoding: 'utf8', stdio: 'pipe' }).trim()
  git('init', '-b', 'main')
  git('add', 'vault')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'init vault')
  const mainCommit = git('rev-parse', 'HEAD')

  const board = createBlackboard(join(root, 'board.sqlite'))
  const task = board.tasks.create({ title: 'Reflect test', goal_md: 'Fix timeout', created_by: 'api' })
  const failed = board.runs.start({
    task_id: task.id, role_id: 'coder', node_id: 'local', driver_type: 'acp', compiled_config_hash: 'h-before',
  })
  board.runs.finish(failed.id, { status: 'failed', cost_usd: 2.5, error_summary: 'Command timed out' })
  const pending = board.approvals.createPending({
    task_id: task.id, run_id: failed.id, source: 'playbook_gate', action_summary: 'Merge', payload_json: '{}',
  })
  board.approvals.decide(pending.id, { status: 'rejected', decision_note: 'Tighten coder prompt rules' })

  const updatedPrompt = readFileSync(join(vaultDir, 'prompts/coder.md'), 'utf8') + '\n- 严格控制命令超时并优先跑通边界验证。\n'
  let proposeDisallowed = false
  daemon = createDaemon({
    config: config(),
    board,
    reflectorAnalyzer: async () => proposeDisallowed
      ? [{ targetPath: 'AGENTS.md', content: 'forbidden', summary: 'bad', rationale: 'test' }]
      : [{
          targetPath: 'vault/prompts/coder.md',
          content: updatedPrompt,
          summary: 'Tighten timeout rules',
          rationale: 'Address timeout failure and rejection feedback',
        }],
  })
  url = (await daemon.start()).url

  // Auth, method, and payload boundary checks
  expect((await fetch(url + '/api/reflector/reports')).status).toBe(401)
  expect((await fetch(url + '/api/reflector/run', { method: 'POST' })).status).toBe(401)
  expect((await post('/api/reflector/reports', {})).status).toBe(405)
  expect((await get('/api/reflector/run')).status).toBe(405)
  expect((await post('/api/reflector/run', { unknownField: 1 })).status).toBe(400)
  expect(await (await get('/api/reflector/reports')).json()).toEqual([])

  // Empty-body POST runs reflection with defaults and commits to hitch-dev/reflect-<id>
  const runResponse = await fetch(url + '/api/reflector/run', { headers, method: 'POST' })
  expect(runResponse.status).toBe(200)
  const report = await runResponse.json()
  expect(report.error).toBeNull()
  expect(report.signals.runs).toHaveLength(1)
  expect(report.signals.rejections).toHaveLength(1)
  expect(report.changes.branch).toBe('hitch-dev/reflect-' + report.id)
  expect(report.changes.hashes.find((h: { roleId: string }) => h.roleId === 'coder')?.changed).toBe(true)
  expect(git('rev-parse', 'refs/heads/main')).toBe(mainCommit)

  const reports = await (await get('/api/reflector/reports')).json()
  expect(reports).toMatchObject([{ id: report.id, branch: 'hitch-dev/reflect-' + report.id, error: null }])

  const events: { event_type: string; payload_json: string }[] = await (await get('/api/events')).json()
  expect(events.some(e => e.event_type === 'reflection_completed' && JSON.parse(e.payload_json).id === report.id)).toBe(true)

  // Disallowed path proposal returns 422 and creates no extra branch
  proposeDisallowed = true
  const rejectedResponse = await post('/api/reflector/run', { costThresholdUsd: 1 })
  expect(rejectedResponse.status).toBe(422)
  const rejectedReport = await rejectedResponse.json()
  expect(rejectedReport.error).toContain('Disallowed proposal path')
  expect(rejectedReport.changes).toBeNull()
  expect(git('for-each-ref', '--format=%(refname:short)', 'refs/heads/').split('\n').sort())
    .toEqual(['hitch-dev/reflect-' + report.id, 'main'].sort())
})

it('switches engines, rejects HTTP process overrides before starting a driver, and closes active sessions', async () => {
  const path = '/api/main-agent/runtime'
  const close = vi.fn(async () => {})
  let holdPrompt: (() => void) | undefined
  let releasePrompt: (() => void) | undefined
  const factory = vi.fn(() => ({
    close, start: async () => {}, createSession: async () => 's',
    prompt: async (text: string) => {
      if (text.endsWith('hold')) {
        holdPrompt?.()
        await new Promise<void>(resolve => { releasePrompt = resolve })
      }
      return { stopReason: 'end_turn' }
    },
  }))
  daemon = createDaemon({config:config(),driverFactory:factory,env:{PATH:''}})
  url = (await daemon.start()).url
  expect(await (await get(path)).json()).toMatchObject({runtime:null,available:false})
  for (const bad of [{command:'local-only'}, {args:[]}, {cliPreset:'unknown'}, {cliPreset:undefined}])
    expect((await post(path,{driver:'acp',cliPreset:'codex',...bad})).status).toBe(400)
  expect(factory).not.toHaveBeenCalled()
  const provider = {api:'anthropic-messages', model:'offline',baseUrl:'https://model.test',apiKey:'fixture-sensitive-value'}
  for (const bad of [{api:'bad'}, {baseUrl:'bad'}, {apiKey:'secret://missing_ref'}])
    expect((await post(path,{driver:'pi',provider:{...provider,...bad}})).status).toBe(400)
  for (const cliPreset of ['antigravity','codex']) {
    expect(await (await post(path,{driver:'acp',cliPreset})).json()).toMatchObject({available:true,runtime:{driver:'acp',cliPreset}})
    expect((await post('/api/main-agent/prompt',{text:'test'})).status).toBe(200)
    expect(await (await post(path,{driver:'pi',provider})).json()).toMatchObject({runtime:{provider:{hasApiKey:true}}})
    expect(await (await get(path)).text()).not.toContain(provider.apiKey)
    expect(await (await get('/api/events')).text()).not.toContain(provider.apiKey)
  }
  await post(path,{driver:'acp',cliPreset:'codex'})
  const started = new Promise<void>(resolve => { holdPrompt = resolve })
  const inFlight = post('/api/main-agent/prompt', { text: 'hold' })
  await started
  expect((await post(path, { driver: 'acp', cliPreset: 'antigravity' })).status).toBe(409)
  releasePrompt!()
  expect((await inFlight).status).toBe(200)
  await daemon.close(); expect(close).toHaveBeenCalledTimes(3)
})
it.each(['codex','antigravity'])('starts %s from the environment without a Pi model', async preset => {
  daemon = daemonFromEnvironment(root,{HITCH_PORT:'0', HITCH_MAIN_DRIVER:'acp',HITCH_MAIN_CLI_PRESET:preset}); url=(await daemon.start()).url
  expect(await (await get('/api/main-agent/runtime')).json()).toMatchObject({runtime:{driver:'acp',cliPreset:preset}})
})
it.each([true,false])('loads Pi environment (legacy=%s)', async legacy => {
  const env = legacy ? {HITCH_MODEL_ID:'m',HITCH_MODEL_BASE_URL:'https://model.test',HITCH_MODEL_API_KEY:'secret://key'} :
    {HITCH_PROVIDER_MODEL:'m',HITCH_PROVIDER_BASE_URL:'https://model.test',HITCH_PROVIDER_API:'anthropic-messages',HITCH_PROVIDER_API_KEY:'secret://key'}
  daemon = daemonFromEnvironment(root,{...env,HITCH_PORT:'0',HITCH_SECRET_KEY:'fixture-value'}); url=(await daemon.start()).url
  expect(await (await get('/api/main-agent/runtime')).json()).toMatchObject({runtime:{driver:'pi',provider:{model:'m',hasApiKey:true,api:legacy?'openai-completions':'anthropic-messages'}}})
})

it('does not leak host provider credentials after hot-switching Pi to a new endpoint without apiKey', async () => {
  const hits: { headers: Record<string, unknown> }[] = []
  const providerServer = createServer((req, res) => {
    hits.push({ headers: { ...req.headers } })
    res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'unauthorized' } }))
  })
  providerServer.listen(0, '127.0.0.1')
  await once(providerServer, 'listening')
  const baseUrl = 'http://127.0.0.1:' + (providerServer.address() as AddressInfo).port + '/v1'
  vi.stubEnv('OPENAI_API_KEY', 'host-daemon-openai-canary')
  try {
    daemon = createDaemon({ config: config() })
    url = (await daemon.start()).url
    const switched = await post('/api/main-agent/runtime', {
      driver: 'pi', provider: { provider: 'openai', api: 'openai-completions', model: 'offline', baseUrl },
    })
    expect(switched.status).toBe(200)
    expect(await switched.json()).toMatchObject({ runtime: { provider: { hasApiKey: false } } })
    const prompted = await (await post('/api/main-agent/prompt', { text: 'hello' })).json()
    expect(prompted.errorMessage).toContain('No API key')
    expect(JSON.stringify(prompted)).not.toContain('host-daemon-openai-canary')
    expect(hits).toHaveLength(0)
  } finally {
    providerServer.closeAllConnections()
    await new Promise<void>(resolve => providerServer.close(() => resolve()))
  }
})

it('uses daemon repoRoot as ACP session cwd even when vaultDir is separate', async () => {
  const separateVault = mkdtempSync(join(realpathSync.native(tmpdir()), 'hitch-separate-vault-'))
  const mockAcp = join(root, 'cwd-acp.cjs')
  writeFileSync(mockAcp, `const send = frame => console.log(JSON.stringify({jsonrpc:'2.0',...frame}))
let cwd = ''
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const f = JSON.parse(line)
  if (f.method === 'initialize') send({id:f.id,result:{protocolVersion:1}})
  else if (f.method === 'session/new') { cwd = f.params.cwd; send({id:f.id,result:{sessionId:'s'}}) }
  else if (f.method === 'session/prompt') {
    send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:cwd}}}})
    send({id:f.id,result:{stopReason:'end_turn'}})
  }
})`)
  try {
    cpSync(vaultDir, separateVault, { recursive: true })
    daemon = daemonFromEnvironment(root, {
      HITCH_PORT: '0', HITCH_VAULT_DIR: separateVault, HITCH_MAIN_DRIVER: 'acp', HITCH_MAIN_CLI_PRESET: 'codex',
      HITCH_ACP_CODEX_CMD: process.execPath, HITCH_ACP_CODEX_ARGS: JSON.stringify([mockAcp]),
    })
    url = (await daemon.start()).url
    const reply = await (await post('/api/main-agent/prompt', { text: 'where' })).json()
    expect(reply).toEqual({ text: root })
  } finally {
    await daemon?.close()
    rmSync(separateVault, { recursive: true, force: true })
  }
})

it.each(['', '   ', 'invalid'])('fails fast on explicit invalid HITCH_MAIN_DRIVER=%j at startup', async badDriver => {
  daemon = daemonFromEnvironment(root, { HITCH_PORT: '0', HITCH_MAIN_DRIVER: badDriver })
  await expect(daemon.start()).rejects.toThrow()
})

it('starts unconfigured when main role is absent and HITCH_MAIN_DRIVER is unset', async () => {
  rmSync(join(vaultDir, 'roles/main.yaml'))
  daemon = daemonFromEnvironment(root, { HITCH_PORT: '0' })
  url = (await daemon.start()).url
  expect(await (await get('/api/main-agent/runtime')).json()).toMatchObject({ available: false, runtime: null })
})

it.each([
  { book: 'feature-delivery', decision: 'approved', stages: ['plan', 'approve_plan', 'implement', 'review', 'implement', 'review', 'completed'] },
  { book: 'feature-delivery', decision: 'rejected', stages: ['plan', 'approve_plan', 'cancelled'] },
  { book: 'quick-review', decision: null, stages: ['implement', 'review', 'completed'] },
])('runs stock $book (decision=$decision) through the daemon', async ({ book, decision, stages }) => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 10000, stdio: 'pipe' })
  git('init', '-b', 'main')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { verify: 'node --check implementation.js' } }))
  git('add', 'package.json')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture')
  const manager = new WorktreeManager()
  daemon = createDaemon({ config: config(), secretProvider: { get: () => undefined },
    worktreeManager: {
      createWorktree: manager.createWorktree.bind(manager),
      runVerify: (cwd, opts) => manager.runVerify(cwd, { ...opts, command: process.execPath, args: ['--run', 'verify'] }),
    },
    driverFactory: () => new AcpSessionDriver({ command: process.execPath,
      args: [fileURLToPath(new URL('../../core-orchestrator/test/mock-acp.mjs', import.meta.url))],
      env: { HITCH_TEST_MODE: decision === 'approved' ? 'revise_once' : 'normal' } }) })
  url = (await daemon.start()).url
  expect(await (await get('/api/vault/check')).json()).toEqual({ ok: true, errors: [] })
  const response = await post(`/api/playbooks/${book}/run`, { title: 'Smoke', goal_md: 'Implement the change' })
  expect(response.status).toBe(202)
  const { taskId } = await response.json()
  const detail = async () => (await get('/api/tasks/' + taskId)).json()
  if (decision) {
    const approval = await vi.waitFor(async () => {
      const [row] = await (await get('/api/approvals')).json()
      expect(row).toMatchObject({ task_id: taskId, source: 'playbook_gate' })
      return row
    }, { timeout: 8000 })
    expect(await detail()).toMatchObject({ task: { current_stage: 'approve_plan', status: 'awaiting_approval' },
      artifacts: [{ kind: 'plan' }] })
    expect((await post(`/api/approvals/${approval.id}/decide`, { status: decision })).status).toBe(200)
  }
  const result = await vi.waitFor(async () => {
    const result = await detail()
    expect(result.task.status, JSON.stringify(result.runs)).toBe(stages.at(-1))
    return result
  }, { timeout: 10000 })
  const events: { event_type: string; payload_json: string }[] = await (await get('/api/events?taskId=' + taskId)).json()
  expect(events.filter(e => e.event_type === 'stage_transition').map(e => JSON.parse(e.payload_json)))
    .toEqual(stages.slice(1).map((to, i) => ({ from: stages[i], to })))
  expect(events.filter(e => e.event_type === 'approval_requested')).toHaveLength(decision ? 1 : 0)
  const roleStages = stages.filter(stage => ['plan', 'implement', 'review'].includes(stage))
  expect(result.runs).toMatchObject(roleStages.map(stage => ({
    role_id: stage === 'review' ? 'reviewer' : 'coder', status: 'succeeded',
  })))
  expect(result.artifacts.filter((a: { kind: string }) => a.kind === 'test_log'))
    .toHaveLength(stages.filter(stage => stage === 'implement').length)
}, 25000)

it('serves the built web app on the daemon port and keeps API routing independent', async () => {
  daemon = daemonFromEnvironment(root, { HITCH_WEB_DIST_DIR: 'public', HITCH_PORT: '0', HITCH_AUTH_TOKEN: 'offline-fixture' })
  url = (await daemon.start()).url
  const dir = join(root, 'public')
  expect((await fetch(url)).status).toBe(503)
  mkdirSync(join(dir, 'assets'), { recursive: true })
  const unavailable = await fetch(url)
  expect(unavailable.status).toBe(503)
  expect(await unavailable.text()).toContain('pnpm build')
  expect((await fetch(url + '/health')).status).toBe(200)
  expect((await get('/api/tasks')).status).toBe(200)
  writeFileSync(join(dir, 'index.html'), '<main>Hitch</main>')
  writeFileSync(join(dir, 'assets/main-12345678.js'), 'export {}')
  for (const path of ['/', '/tasks/123', '/apiary']) {
    const page = await fetch(url + path)
    expect(page.status).toBe(200)
    expect(page.headers.get('Cache-Control')).toBe('no-cache')
    expect(await page.text()).toBe('<main>Hitch</main>')
  }
  const head = await fetch(url + '/assets/main-12345678.js', { method: 'HEAD' })
  expect(head.status).toBe(200)
  expect(head.headers.get('Content-Type')).toContain('javascript')
  expect(head.headers.get('Content-Length')).toBe('9')
  expect(head.headers.get('Cache-Control')).toContain('immutable')
  expect(await head.text()).toBe('')
  expect((await fetch(url + '/assets/missing.js')).status).toBe(404)
  const method = await fetch(url, { method: 'POST' })
  expect(method.status).toBe(405)
  expect(method.headers.get('Allow')).toBe('GET, HEAD')
  for (const path of ['/api', '/api/unknown']) {
    expect((await fetch(url + path)).status).toBe(401)
    const unknown = await get(path)
    expect(unknown.status).toBe(404)
    expect(await unknown.json()).toHaveProperty('error')
  }
  symlinkSync(vaultDir, join(dir, 'link'), 'junction')
  for (const [path, status] of [['/link/mcps.yaml', 403], ['/.private', 403], ['/a/..%2fplaceholder', 403],
    ['/a/%2e%2e%2fplaceholder', 403], ['/name%00', 403], ['/name%zz', 400]] as const) {
    expect((await fetch(url + path)).status, path).toBe(status)
  }
})

it('accepts HTTP absolute-form targets while preserving raw static path segments', async () => {
  daemon = createDaemon({ config: config() })
  url = (await daemon.start()).url
  const dist = join(root, 'apps/web/dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'index.html'), 'web home')
  for (const [path, auth, status, content] of [
    ['/health', false, 200, '"status":"ok"'], ['/api/tasks', false, 401, 'Bearer'],
    ['/api/tasks', true, 200, '[]'], ['/tasks/123?view=overview', false, 200, 'web home'],
    ['/tasks/../index.html', false, 403, 'Forbidden path'],
  ] as const) {
    const request = httpGet(url, { path: url + path, headers: auth ? headers : {} })
    const [response] = await once(request, 'response') as [import('node:http').IncomingMessage]
    let text = ''
    for await (const chunk of response) text += chunk
    expect(response.statusCode, path).toBe(status)
    expect(text).toContain(content)
  }
})

const runtimePath = '/api/main-agent/runtime'
const detectPath = runtimePath + '/detect'
const codex = { driver: 'acp', cliPreset: 'codex' }

it('restores safe selections, prefers explicit settings, and clears persistence for memory-only credentials', async () => {
  const file = join(root, '.runtime/main-agent-runtime.json')
  const env = { HITCH_PORT: '0', PATH: '', HITCH_PTY_CODEX_CMD: process.execPath, HITCH_SECRET_MODEL: 'resolved-fixture' }
  const start = async (extra: NodeJS.ProcessEnv = {}) => {
    daemon = daemonFromEnvironment(root, { ...env, ...extra })
    url = (await daemon.start()).url
    return (await get(runtimePath)).json()
  }
  expect(await start()).toMatchObject({ autoConfigured: true, runtime: { ...codex, executionMode: 'cli_fallback' } })
  const pi = { driver: 'pi', provider: { provider: 'custom', api: 'openai-completions', model: 'm', baseUrl: 'https://model.test', apiKey: 'secret://model' } }
  expect(await (await post(runtimePath, pi)).json()).toMatchObject({ autoConfigured: false, runtime: { driver: 'pi' } })
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(pi)
  await daemon.close()
  expect(await start()).toMatchObject({ autoConfigured: false, runtime: { driver: 'pi', provider: { hasApiKey: true } } })
  await daemon.close()
  expect(await start({ HITCH_MAIN_DRIVER: 'acp', HITCH_MAIN_CLI_PRESET: 'dsh' })).toMatchObject({ autoConfigured: false, runtime: { cliPreset: 'dsh' } })
  const key = 'memory-only-canary'
  const result = await post(runtimePath, { ...pi, provider: { ...pi.provider, apiKey: key } })
  expect(result.status).toBe(200)
  expect(await result.text()).not.toContain(key)
  expect(() => readFileSync(file)).toThrow(/ENOENT/)
  expect(await (await get('/api/events')).text()).not.toContain(key)
  const dir = join(root, '.runtime')
  for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
    if (statSync(join(dir, name)).isFile()) expect(readFileSync(join(dir, name)).includes(key)).toBe(false)
  }
  await daemon.close()
  expect(await start()).toMatchObject({ autoConfigured: true, runtime: codex })
})

it('refreshes detection, connects an idle agent and preserves it when the executable disappears', async () => {
  const env: NodeJS.ProcessEnv = { PATH: '' }
  daemon = createDaemon({ config: config(), env })
  const address = await daemon.start()
  url = address.url
  expect(await (await get(runtimePath)).json()).toMatchObject({ available: false, autoConfigured: false,
    hostInfo: { port: address.port, platform: process.platform, arch: process.arch, mode: 'dev' } })
  env.HITCH_ACP_CODEX_CMD = process.execPath
  env.HITCH_ACP_CODEX_ARGS = JSON.stringify(['--api-key', 'detect-canary'])
  expect(await (await post(detectPath, undefined)).json()).toMatchObject({ available: false,
    detectedPresets: expect.arrayContaining([expect.objectContaining({ preset: 'codex', mode: 'acp', args: ['--api-key', '[REDACTED]'] })]) })
  expect((await post(detectPath, { unknown: true })).status).toBe(400)
  const stream = await get('/api/events/stream')
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
  try {
    expect(await (await post(detectPath, { autoConnect: true })).json()).toMatchObject({ autoConfigured: true, runtime: codex })
    let event = ''
    while (!event.includes('\n\n')) event += (await reader.read()).value
    expect(event).toContain('event: main_agent_runtime_changed')
  } finally { await reader.cancel() }
  expect(JSON.parse(readFileSync(join(root, '.runtime/main-agent-runtime.json'), 'utf8'))).toEqual(codex)
  delete env.HITCH_ACP_CODEX_CMD
  expect(await (await post(detectPath, { autoConnect: true })).json()).toMatchObject({ runtime: codex,
    detectedPresets: expect.arrayContaining([expect.objectContaining({ preset: 'codex', mode: 'unavailable' })]) })
})

it.each(['{', JSON.stringify({ ...codex, command: 'local-only' }), JSON.stringify({ driver: 'pi' })])('recovers from unusable saved runtime %s', async contents => {
  mkdirSync(join(root, '.runtime'))
  writeFileSync(join(root, '.runtime/main-agent-runtime.json'), contents)
  daemon = createDaemon({ config: config(), env: { PATH: '', HITCH_ACP_CODEX_CMD: process.execPath } })
  url = (await daemon.start()).url
  expect(await (await get(runtimePath)).json()).toMatchObject({ autoConfigured: true, runtime: codex })
})

it('reports missing executables and redacts failing CLI stderr in HTTP and logs', async () => {
  const env: NodeJS.ProcessEnv = { PATH: '', HITCH_ACP_CODEX_CMD: join(root, 'missing-adapter') }
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const vault = loadVault(vaultDir)
    vault.roles.get('main')!.permissions.limits.timeout_sec = 1
    daemon = createDaemon({ config: config(), env, vault })
    url = (await daemon.start()).url
    await post(runtimePath, codex)
    const missing = await post('/api/main-agent/prompt', { text: 'hi' })
    expect(missing.status).toBe(503)
    expect(await missing.text()).toMatch(/missing-adapter.*install/i)
    const file = join(root, 'fail.cjs')
    writeFileSync(file, `console.error('Bearer cli-canary apiKey="key-canary"'); process.exitCode = 7; process.stdin.resume()`)
    env.HITCH_PTY_CODEX_CMD = process.execPath
    env.HITCH_PTY_CODEX_ARGS = JSON.stringify([file])
    await post(runtimePath, codex)
    const failed = await post('/api/main-agent/prompt', { text: 'hi' })
    expect(failed.status).toBe(502)
    const detail = await failed.text()
    expect(detail).toContain('code 7')
    expect(log.mock.calls.flat().join(' ')).toContain('code 7')
    expect(detail + JSON.stringify(log.mock.calls)).not.toMatch(/cli-canary|key-canary/)
    writeFileSync(file, 'setInterval(() => {}, 1000)')
    expect((await post('/api/main-agent/prompt', { text: 'hi' })).status).toBe(504)
    env.HITCH_ACP_CODEX_CMD = process.execPath
    writeFileSync(file, "process.stdin.once('data', () => console.log('invalid handshake'))")
    env.HITCH_ACP_CODEX_ARGS = JSON.stringify([file])
    await post(runtimePath, codex)
    expect((await post('/api/main-agent/prompt', { text: 'hi' })).status).toBe(502)
    writeFileSync(file, "process.stdin.once('data', () => process.exit(0))")
    expect((await post('/api/main-agent/prompt', { text: 'hi' })).status).toBe(502)
    expect(log.mock.calls.flat().join(' ')).toMatch(/ACP (?:stdout closed|exited)/)
  } finally { log.mockRestore() }
})

it('returns 502 when a CLI exits nonzero and its stderr reports an upstream timeout', async () => {
  const file = join(root, 'upstream-error.cjs')
  writeFileSync(file, `process.stdin.resume(); console.error('upstream timed out: retry later'); process.exitCode = 7`)
  daemon = createDaemon({ config: config(), env: { PATH: '', HITCH_PTY_CODEX_CMD: process.execPath,
    HITCH_PTY_CODEX_ARGS: JSON.stringify([file]) } })
  url = (await daemon.start()).url
  const response = await post('/api/main-agent/prompt', { text: 'hi' })
  expect(response.status).toBe(502)
  expect(await response.text()).toContain('exited with code 7: upstream timed out: retry later')
})

it.each(['', ' \t '])('leaves CORS disabled for a blank HITCH_CORS_ORIGINS=%j', async origins => {
  daemon = daemonFromEnvironment(root, { HITCH_PORT: '0', HITCH_CORS_ORIGINS: origins, PATH: '' })
  url = (await daemon.start()).url
  const response = await fetch(url + '/health', { headers: { Origin: 'https://console.test' } })
  expect(response.status).toBe(200)
  expect(response.headers.has('access-control-allow-origin')).toBe(false)
})

it('allows exact CORS origins and preflights while authenticating actual API calls', async () => {
  const origin = 'https://console.test'
  const env = { HITCH_PORT: '0', HITCH_AUTH_TOKEN: 'offline-fixture', HITCH_CORS_ORIGINS: origin + ', http://localhost:3000' }
  for (const invalid of ['*', 'https://*.test', origin + '/', origin + '?a', origin + '#x', 'file://host']) {
    expect(() => daemonFromEnvironment(root, { ...env, HITCH_CORS_ORIGINS: invalid })).toThrow()
  }
  daemon = daemonFromEnvironment(root, env)
  url = (await daemon.start()).url
  for (const path of ['/health', detectPath]) {
    const response = await fetch(url + path, { method: 'OPTIONS', headers: { Origin: origin } })
    expect(response.status).toBe(204)
    expect(response.headers.get('access-control-allow-origin')).toBe(origin)
    expect(response.headers.get('vary')).toContain('Origin')
    expect(response.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type, Last-Event-ID')
    expect(response.headers.get('access-control-allow-methods')).toBe('GET, POST, OPTIONS')
  }
  for (const method of ['GET', 'POST']) expect((await fetch(url + runtimePath, { method, headers: { Origin: origin } })).status).toBe(401)
  const denied = await fetch(url + detectPath, { method: 'OPTIONS', headers: { Origin: origin + '.other' } })
  expect(denied.status).toBe(401)
  expect(denied.headers.has('access-control-allow-origin')).toBe(false)
})

it('preserves the active selection and removes the temporary file after a failed rename', async () => {
  daemon = createDaemon({ config: config(), env: { PATH: '', HITCH_MAIN_DRIVER: 'acp', HITCH_MAIN_CLI_PRESET: 'gemini-cli' } })
  url = (await daemon.start()).url
  const dir = join(root, '.runtime')
  mkdirSync(join(dir, 'main-agent-runtime.json'))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    expect((await post(runtimePath, codex)).status).toBe(500)
    expect(await (await get(runtimePath)).json()).toMatchObject({ runtime: { cliPreset: 'gemini-cli' } })
    expect(readdirSync(dir).some(name => name.endsWith('.tmp'))).toBe(false)
    expect(log.mock.calls.flat().join(' ')).toContain('rename')
  } finally { log.mockRestore() }
})


it('respects an ACP main role when another preset is detectable', async () => {
  const vault = loadVault(vaultDir)
  Object.assign(vault.roles.get('main')!.runtime, { driver: 'acp', cli_preset: 'dsh' })
  daemon = createDaemon({ config: config(), vault, env: { PATH: '', HITCH_ACP_CODEX_CMD: process.execPath } })
  url = (await daemon.start()).url
  expect(await (await get(runtimePath)).json()).toMatchObject({ autoConfigured: false, runtime: { cliPreset: 'dsh' } })
})

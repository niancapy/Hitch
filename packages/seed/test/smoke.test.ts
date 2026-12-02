import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { PassThrough } from 'node:stream'
import { Agent } from '@earendil-works/pi-agent-core'
import type { AcpSessionDriver } from '../src/acp-driver.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validateToolCall } from '@earendil-works/pi-ai'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTools } from '../src/tools.js'

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'hitch-seed-')) })
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function setup() {
  const cwd = join(root, '.runtime/worktrees/example')
  const onPermission = vi.fn(() => 'yes')
  const tools = createTools({
    repoRoot: root, vaultDir: join(root, 'vault'), onPermission,
    preset: () => ({
      command: process.execPath,
      args: [fileURLToPath(new URL('./fixtures/mock-acp-agent.mjs', import.meta.url))],
      env: { HITCH_TEST_CWD: cwd },
    }),
  })
  return { tools, cwd, onPermission }
}

it('registers five tools with required arguments validated by Pi', () => {
  const { tools } = setup()
  expect(tools.map(tool => tool.name)).toEqual([
    'memory_read', 'memory_write', 'dispatch_coder', 'verify_worktree', 'inspect_diff',
  ])
  for (const { name } of tools) {
    expect(() => validateToolCall([...tools], { type: 'toolCall', id: 'call', name, arguments: {} })).toThrow()
  }
})

it('round-trips nested memory and confines reads and writes to memory', async () => {
  const { tools: [read, write] } = setup()
  await write.execute('w', { path: 'notes\\log', content: 'first' })
  expect((await read.execute('r', { path: 'notes/log' })).content).toEqual([{ type: 'text', text: 'first' }])
  const memory = join(root, 'vault/memory')
  await writeFile(join(root, 'outside'), 'original')
  await symlink(root, join(memory, 'link'))
  await symlink(join(root, 'missing'), join(memory, 'dangling'))
  for (const path of ['../outside', join(root, 'outside'), 'link/outside', 'link/new/nested', 'link\\new/nested', 'dangling']) {
    await expect(read.execute('r', { path })).rejects.toThrow()
    await expect(write.execute('w', { path, content: 'changed' })).rejects.toThrow()
  }
  expect(await readFile(join(root, 'outside'), 'utf8')).toBe('original')
  await expect(readFile(join(root, 'new/nested'))).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(readFile(join(root, 'missing'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('dispatches twice in the same worktree, streams, requests permission, inspects and verifies', async () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, timeout: 10000 })
  git('init', '-qb', 'main')
  await writeFile(join(root, 'package.json'), JSON.stringify({ scripts: { verify: 'node --version' } }))
  await mkdir(join(root, 'migrations'))
  await writeFile(join(root, 'migrations/001.sql'), '-- baseline')
  git('add', 'package.json', 'migrations')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const { tools: [, , dispatch, verify, inspect], cwd, onPermission } = setup()
  const update = vi.fn()
  const task = { taskId: 'example' }
  for (const stopReason of ['end_turn', 'refusal']) {
    if (stopReason === 'refusal') onPermission.mockReturnValue('no')
    const result = await dispatch.execute('call', { ...task, prompt: 'turn' }, undefined, update)
    const { sessionId } = result.details as { sessionId: string }
    expect(() => process.kill(Number(sessionId), 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }))
    expect(result.details).toMatchObject({ stopReason, output: '你好', branch: 'hitch-dev/example' })
  }
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ content: [{ type: 'text', text: '你好' }] }))
  expect(onPermission).toHaveBeenCalledTimes(2)
  for (const file of ['AGENTS.md', 'notes.md', 'migrations/001.sql', 'migrations/002.sql']) {
    await writeFile(join(cwd, file), 'changed')
  }
  expect((await inspect.execute('call', task)).details).toMatchObject({
    touchedProtectedPaths: ['migrations/001.sql', 'AGENTS.md'],
  })
  expect((await verify.execute('call', task)).details).toMatchObject({ ok: true, exitCode: 0 })
})

it.each(['timeout', 'allow A and reject B'])('routes overlapping ACP requests and a single /exit: %s', async scenario => {
  vi.resetModules()
  const { ACP_PRESETS, AcpSessionDriver: Driver } = await import('../src/acp-driver.js')
  const cwd = process.cwd()
  const input = new PassThrough()
  const output = new PassThrough()
  const terminal = createInterface({ input, output })
  const timeoutError = vi.fn()
  const prompt = Driver.prototype.prompt
  vi.spyOn(Driver.prototype, 'prompt').mockImplementation(function (this: AcpSessionDriver, text, handlers) {
    return prompt.call(this, text, { ...handlers, timeoutMs: scenario === 'timeout' ? 300 : 1000 })
  })
  vi.spyOn(Agent.prototype, 'prompt').mockImplementation(async function (this: Agent) {
    const dispatch = this.state.tools.find(tool => tool.name === 'dispatch_coder')!
    await dispatch.execute('call', { taskId: 'example', prompt: 'turn' }).catch(timeoutError)
  })
  vi.doMock('node:readline/promises', () => ({ createInterface: () => terminal }))
  let commands = 0
  const questions: string[] = []
  output.on('data', chunk => {
    const match = /"toolCallId":"([AB])"/.exec(String(chunk))
    if (!match) return
    questions.push(match[1]!)
    if (scenario !== 'timeout') setImmediate(() => input.write(match[1] === 'A' ? 'y\n' : 'n\n'))
  })
  vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
    if (chunk === 'hitch> ') {
      commands++
      if (commands === 1) input.write('dispatch\n')
      if (commands === 2) input.write('/exit\n')
    }
    return true
  })
  try {
    const launcher = join(root, 'mock-cli.mjs')
    await writeFile(launcher, `#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
const encode = frame => JSON.stringify({ jsonrpc: '2.0', ...frame })
const send = frame => console.log(encode(frame))
let promptId
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, result } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } })
  else if (method === 'session/new') send({ id, result: { sessionId: 'session' } })
  else if (method === 'session/prompt') {
    promptId = id
    const requests = ['A', 'B'].map(key => encode({ id: key, method: 'session/request_permission',
      params: { sessionId: 'session', toolCall: { toolCallId: key }, options: [
        { kind: 'allow_once', name: 'Allow', optionId: key + '-yes' },
        { kind: 'reject_once', name: 'Reject', optionId: key + '-no' },
      ] } }))
    console.log(requests.join('\\n'))
  } else {
    assert.deepEqual(result.outcome, { outcome: 'selected', optionId: id === 'A' ? 'A-yes' : 'B-no' })
    if (id === 'B') send({ id: promptId, result: { stopReason: 'end_turn' } })
  }
}
`, { mode: 0o755 })
    vi.spyOn(ACP_PRESETS.codex, 'command', 'get').mockReturnValue(launcher)
    vi.stubEnv('HITCH_DEFAULT_ACP_PRESET', 'codex')
    vi.stubEnv('HITCH_MODEL_BASE_URL', 'http://localhost.invalid')
    vi.stubEnv('HITCH_MODEL_API_KEY', 'offline')
    vi.stubEnv('HITCH_MODEL_ID', 'offline')
    vi.stubEnv('HITCH_VAULT_DIR', join(root, 'vault'))
    process.chdir(root)
    execFileSync('git', ['init', '-qb', 'main'], { timeout: 10000 })
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      'commit', '--allow-empty', '-qm', 'base'], { timeout: 10000 })
    // Bound a regression that would consume /exit and leave stdin waiting forever.
    const deadline = setTimeout(() => input.end(), 3000)
    try {
      await import('../src/main.js')
      expect(input.writableEnded).toBe(false)
      if (scenario === 'timeout') {
        expect(questions).toEqual(['A'])
        expect(timeoutError).toHaveBeenCalledWith(expect.objectContaining({ message: 'session/prompt timed out' }))
      } else {
        expect(questions).toEqual(['A', 'B'])
        expect(timeoutError).not.toHaveBeenCalled()
      }
      expect(commands).toBe(2)
    } finally {
      clearTimeout(deadline)
    }
  } finally {
    process.chdir(cwd)
    terminal.close()
    input.destroy()
    output.destroy()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    vi.doUnmock('node:readline/promises')
  }
})

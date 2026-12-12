import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { MainAgentSessionManager } from '../src/index.js'
import { board, vault, root } from './fixture.js'

let manager: MainAgentSessionManager
const dispatchPlaybook = vi.fn(async () => ({ taskId: 'task', status: 'queued', currentStage: 'init' }))
function setup(load = false, idleTimeoutMs = 60000) {
  manager = new MainAgentSessionManager({ board, vault, vaultDir: root, repoRoot: root, idleTimeoutMs,
    dispatcher: { dispatchPlaybook }, runtime: { driver: 'acp', cliPreset: 'codex', command: process.execPath,
      args: [fileURLToPath(new URL('./mock-chat.mjs', import.meta.url)), ...(load ? ['load'] : [])] } })
  return manager.createSession().id
}
afterEach(async () => { await manager.close() })

it('isolates roles, persists interrupts, prioritizes steer before FIFO and hands off the conversation', async () => {
  const id = setup()
  const cwd = join(root, 'code')
  mkdirSync(cwd)
  const coder = manager.createSession({ cwd, roleId: 'coder', cliPreset: 'codex' })
  const first = manager.submitPrompt(id, 'wait')
  await manager.submitPrompt(coder.id, 'code')
  const code = JSON.parse(board.chatSessions.listMessages(coder.id)[1]!.content_md)
  expect(code).toMatchObject({ cwd, main: false })
  expect(code.text).toContain(vault.prompts.get('prompts/coder.md'))
  await vi.waitFor(() => expect(board.events.listAfterSeq({ afterSeq: 0 }).some(event => event.payload_json.includes('partial'))).toBe(true))
  const pid = manager.state(id)!.sessionId
  expect(await manager.submitPrompt(id, 'later')).toEqual({ status: 'queued', position: 1 })
  await manager.submitPrompt(id, 'fix', { mode: 'steer' })
  expect(await first).toMatchObject({ interrupted: true })
  await vi.waitFor(() => expect(manager.isRunning()).toBe(false))
  const messages = board.chatSessions.listMessages(id)
  expect(messages[1]?.content_md).toBe('partial')
  expect(JSON.parse(messages[1]!.blocks_json!).interrupted).toBe(true)
  expect(messages.filter(message => message.role === 'user').map(message => message.content_md)).toEqual(['wait', 'fix', 'later'])
  expect(JSON.parse(messages[3]!.content_md)).toMatchObject({ pid: Number(pid), main: true, cwd: root })
  expect(board.chatSessions.getById(id)?.unread_count).toBe(2)
  expect(manager.markRead(id).attention_state).toBe('idle')
  await manager.promoteSessionToTask(id)
  expect(board.chatSessions.getById(id)?.promoted_task_id).toBe('task')
  expect(dispatchPlaybook).toHaveBeenCalledWith(expect.objectContaining({ goalMd: expect.stringContaining('hand_off') }))
})

it.each([true, false])('resumes idle sessions with load support %s', async load => {
  const id = setup(load, 25)
  await manager.submitPrompt(id, 'previous')
  await vi.waitFor(() => expect(manager.state(id)).toBeUndefined())
  await manager.submitPrompt(id, 'next')
  const reply = JSON.parse(board.chatSessions.listMessages(id).at(-1)!.content_md)
  expect(reply.loaded).toBe(load)
  if (!load) expect(reply.text).toContain('previous')
})

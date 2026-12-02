import { afterEach, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { ArtifactSchema } from '@hitch/shared'
import { createBlackboard, startBlackboardMcpServer } from '../src/index.js'

const root = mkdtempSync(join(tmpdir(), 'hitch-mcp-'))
const board = createBlackboard(join(root, 'board.sqlite'))
let service: Awaited<ReturnType<typeof startBlackboardMcpServer>>
afterEach(async () => {
  try { await service?.close() }
  finally { board.close(); rmSync(root, { recursive: true, force: true }) }
})

it('authenticates each request and isolates independent Planner, Coder and Task B processes', async () => {
  service = await startBlackboardMcpServer(board)
  const task = { title: 'Task', goal_md: 'handoff', created_by: 'owner', worktree_path: root }
  const a = board.tasks.create(task), b = board.tasks.create(task)
  function credential(taskId: string, roleId: string) {
    const run = board.runs.start({ task_id: taskId, role_id: roleId, driver_type: 'acp',
      compiled_config_hash: 'config', node_id: 'local' })
    return service.issueToken({ taskId, runId: run.id, roleId })
  }
  const planner = credential(a.id, 'planner'), coder = credential(a.id, 'coder'), foreign = credential(b.id, 'coder')
  async function call(token: string, name: string, args: object) {
    const { stdout } = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('./client.mjs', import.meta.url)), service.url, 'blackboard_' + name, JSON.stringify(args),
    ], { cwd: root, env: { ...process.env, HITCH_TEST_TOKEN: token }, timeout: 5000, killSignal: 'SIGKILL' })
    return z.object({ isError: z.boolean().optional(), content: z.tuple([z.object({ text: z.string() })]) }).parse(JSON.parse(stdout))
  }
  async function status(token?: string) {
    return (await fetch(service.url, { method: 'POST', headers: {
      'Mcp-Session-Id': 'untrusted', ...(token ? { Authorization: 'Bearer ' + token } : {}),
    } })).status
  }
  expect(await status()).toBe(401)
  expect(await status('unknown')).toBe(401)
  const draft = { kind: 'plan', title: 'Plan', content_md: '# Steps' }
  const write = await call(planner, 'write_artifact', draft)
  const plan = ArtifactSchema.parse(JSON.parse(write.content[0].text))
  expect(plan).toMatchObject({ ...draft, task_id: a.id, created_by_role: 'planner' })
  const context = await call(coder, 'get_context', {})
  expect(JSON.parse(context.content[0].text)).toMatchObject({ task: a, artifacts: [{ id: plan.id }] })
  const read = await call(coder, 'read_artifact', { artifact_id: plan.id })
  expect(JSON.parse(read.content[0].text)).toEqual(plan)
  expect((await call(foreign, 'read_artifact', { artifact_id: plan.id })).isError).toBe(true)
  expect((await call(foreign, 'write_artifact', { ...draft, task_id: a.id })).isError).toBe(true)
  expect(board.artifacts.listByTask(b.id)).toEqual([])
  expect(board.artifacts.listByTask(a.id)).toEqual([plan])
  const signal = await call(coder, 'signal_stage', { outcome: 'ready_for_next', summary: 'done' })
  expect(board.events.listAfterSeq({ afterSeq: 0, taskId: a.id })).toEqual([JSON.parse(signal.content[0].text)])
  service.revokeToken(coder)
  expect(await status(coder)).toBe(401)
}, 30000)

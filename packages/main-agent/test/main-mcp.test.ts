import { expect, it, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { createMainAgent, startMainAgentMcpServer } from '../src/index.js'
import { memory, root, vault } from './fixture.js'

it('requires the exact bearer and closes the loopback endpoint', async () => {
  const server = await startMainAgentMcpServer({ role: vault.roles.get('main')!, memory })
  const headers = { Authorization: 'Bearer ' + server.token }
  try {
    expect((await fetch(server.url)).status).toBe(401)
    expect((await fetch(server.url, { headers: { Authorization: 'Bearer bad' } })).status).toBe(401)
    expect((await fetch(server.url, { headers })).status).toBe(405)
    expect((await fetch(server.url + '/other', { headers })).status).toBe(404)
  } finally { await server.close() }
  await expect(fetch(server.url, { headers })).rejects.toThrow()
})

it('shares Pi permissions with a real ACP child for memory, dispatch and abort', async () => {
  vault.roles.get('main')!.permissions.auto_approve = ['memory:search']
  const requestApproval = vi.fn().mockResolvedValueOnce({ status: 'rejected' }).mockResolvedValueOnce({ status: 'approved' })
    .mockResolvedValueOnce({ status: 'approved' }).mockImplementation(() => new Promise(() => {}))
  const dispatchPlaybook = vi.fn(async () => ({ taskId: 'task', status: 'queued', currentStage: 'init' }))
  const agent = createMainAgent({ vault, vaultDir: root, dispatcher: { dispatchPlaybook }, toolApprovalHandler: { requestApproval },
    runtime: { driver: 'acp', cliPreset: 'codex', command: process.execPath, args: [fileURLToPath(new URL('./mock-chat.mjs', import.meta.url))] } })
  try {
    expect((await agent.prompt('tools')).text).toContain('rejected')
    expect(memory.list()).toEqual([])
    expect((await agent.prompt('tools')).text).toContain('fruit')
    expect(memory.read('note')).toBe('fruit')
    expect(dispatchPlaybook).toHaveBeenCalledOnce()
    const waiting = agent.prompt('tools')
    await vi.waitFor(() => expect(requestApproval).toHaveBeenCalledTimes(4))
    agent.abort()
    await expect(waiting).rejects.toThrow()
  } finally { await agent.close() }
})

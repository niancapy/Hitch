import { createFauxCore, fauxAssistantMessage, getCurrentTools, getSystemMessageText } from '@earendil-works/pi-ai'
import { expect, it, vi } from 'vitest'
import { MainAgent } from '../src/index.js'
import { board, memory, root, vault } from './fixture.js'

it('keeps Pi review turns separate from tools, memory and chat history', async () => {
  memory.write('profile.md', 'private profile')
  const faux = createFauxCore({})
  faux.setResponses([context => {
    const system = context.messages[0]
    expect(system?.role === 'system' && getSystemMessageText(system)).not.toMatch(/private profile|old chat/)
    expect(getCurrentTools(context.messages)).toEqual([])
    return fauxAssistantMessage('review')
  }])
  const agent = new MainAgent({ vault, vaultDir: root, board, reviewOnly: true,
    resume: { history: 'old chat', sessionId: 'old', modeId: null, modelId: null },
    model: faux.getModel(), streamFn: faux.streamSimple })
  try {
    expect(await agent.prompt('evidence')).toEqual({ text: 'review' })
    expect(board.events.listAfterSeq({ afterSeq: 0 })).toEqual([])
  } finally { await agent.close() }
})

it('denies even normally allowed ACP actions, omits MCP and rejects an incomplete turn', async () => {
  const requestApproval = vi.fn()
  const close = vi.fn(async () => {})
  const agent = new MainAgent({ vault, vaultDir: root, board, reviewOnly: true,
    runtime: { driver: 'acp', cliPreset: 'codex' }, toolApprovalHandler: { requestApproval },
    driverFactory: role => ({
      start: async () => {},
      createSession: async ({ mcpServers }) => {
        expect(role.mcps).toEqual([])
        expect(mcpServers).toEqual({})
        return 'review'
      },
      prompt: async (_, handlers) => {
        for (const action of ['memory:write', 'squad:decide_approval', 'squad:dispatch_playbook']) {
          const decision = await handlers!.onPermission!({ sessionId: 'review', toolCall: { toolCallId: '1', action },
            options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] })
          expect(decision).toBe('deny')
        }
        return { stopReason: 'max_tokens' }
      },
      close,
    }) })
  try {
    await expect(agent.prompt('evidence')).rejects.toThrow(/max_tokens/)
    expect(requestApproval).not.toHaveBeenCalled()
  } finally { await agent.close() }
  expect(close).toHaveBeenCalledOnce()
})

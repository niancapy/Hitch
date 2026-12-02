import { createFauxCore, fauxAssistantMessage, fauxToolCall, getSystemMessageText } from '@earendil-works/pi-ai'
import { compileRole } from '@hitch/core-assets'
import { expect, it, vi } from 'vitest'
import { createMainAgent } from '../src/index.js'
import { board, vault, memory, root } from './fixture.js'

it('requires an existing main role with the pi driver', () => {
  const options = { vault, vaultDir: root, model: createFauxCore({}).getModel() }
  expect(() => createMainAgent({ ...options, roleId: 'absent' })).toThrow('Unknown role')
  expect(() => createMainAgent({ ...options, roleId: 'coder' })).toThrow('expected main role')
  vault.roles.get('main')!.runtime.driver = 'acp'
  expect(() => createMainAgent(options)).toThrow('pi driver')
})
it('runs a sequential Pi tool turn, audits the reply and resets the conversation', async () => {
  const faux = createFauxCore({})
  memory.write('profile.md', 'Prefers Chinese')
  const args = { playbookId: 'build', title: 'Build', goalMd: 'Ship' }
  faux.setResponses([context => {
    const system = context.messages[0]
    expect(system?.role === 'system' && getSystemMessageText(system)).toContain('Prefers Chinese')
    return fauxAssistantMessage([fauxToolCall('memory_write', { path: 'note', content: 'remember' }),
      fauxToolCall('squad_dispatch_playbook', args)], { stopReason: 'toolUse' })
  }, context => {
    expect(context.messages.filter(m => m.role === 'toolResult')).toMatchObject([
      { toolName: 'memory_write', isError: false }, { toolName: 'squad_dispatch_playbook', isError: false },
    ])
    return fauxAssistantMessage('Scheduled')
  }])
  const dispatchPlaybook = vi.fn(async () => {
    expect(memory.read('note')).toBe('remember')
    return { taskId: 't1', status: 'running', currentStage: 'plan' }
  })
  const agent = createMainAgent({ vault, vaultDir: root, board, model: faux.getModel(), streamFn: faux.streamSimple,
    dispatcher: { dispatchPlaybook }, toolApprovalHandler: { requestApproval: async () => ({ status: 'approved' }) } })
  expect(agent.getCompiledConfigHash()).toBe(compileRole(vault, { roleId: 'main' }).compiledConfigHash)
  const onTextDelta = vi.fn(), onToolUpdate = vi.fn()
  const reply = await agent.prompt('Remember and dispatch', { onTextDelta, onToolUpdate })
  expect(reply).toEqual({ text: 'Scheduled' })
  expect(onTextDelta.mock.calls.map(([delta]) => delta).join('')).toBe(reply.text)
  expect(onToolUpdate.mock.calls.map(([event]) => event.type)).toContain('tool_execution_end')
  expect(dispatchPlaybook).toHaveBeenCalledWith(args)
  expect(board.events.listAfterSeq({ afterSeq: 0 }).map(e => [e.event_type, JSON.parse(e.payload_json)])).toEqual([
    ['main_agent_prompt', { text: 'Remember and dispatch' }], ['main_agent_reply', reply],
  ])
  expect(agent.getMessages().at(-1)?.role).toBe('assistant')
  agent.reset()
  expect(agent.getMessages().map(m => m.role)).toEqual(['system'])
})
it('releases prompt listeners after cancellation and accepts the next prompt', async () => {
  const faux = createFauxCore({})
  faux.setResponses([fauxAssistantMessage('first response'), fauxAssistantMessage('second')])
  const agent = createMainAgent({ vault, vaultDir: root, model: faux.getModel(), streamFn: faux.streamSimple })
  const controller = new AbortController()
  const onTextDelta = vi.fn(() => controller.abort())
  await agent.prompt('cancel', { signal: controller.signal, onTextDelta })
  expect(controller.signal.aborted).toBe(true)
  const calls = onTextDelta.mock.calls.length
  expect(await agent.prompt('next')).toEqual({ text: 'second' })
  expect(onTextDelta).toHaveBeenCalledTimes(calls)
})

it('releases the prompt while approval is pending and ignores a late approval', async () => {
  const faux = createFauxCore({})
  faux.setResponses([fauxAssistantMessage(fauxToolCall('squad_dispatch_playbook',
    { playbookId: 'build', title: 'Build', goalMd: 'Ship' }), { stopReason: 'toolUse' }),
    fauxAssistantMessage('next reply')])
  let started!: () => void, approve!: (result: { status: 'approved' }) => void
  const requested = new Promise<void>(resolve => { started = resolve })
  const decision = new Promise<{ status: 'approved' }>(resolve => { approve = resolve })
  const dispatchPlaybook = vi.fn(async () => ({ taskId: 't', status: 'running', currentStage: 'plan' }))
  const agent = createMainAgent({ vault, vaultDir: root, model: faux.getModel(), streamFn: faux.streamSimple,
    dispatcher: { dispatchPlaybook }, toolApprovalHandler: { requestApproval() { started(); return decision } } })
  const controller = new AbortController()
  const first = agent.prompt('dispatch', { signal: controller.signal })
  await requested
  controller.abort()
  await first
  expect(await agent.prompt('next')).toEqual({ text: 'next reply' })
  approve({ status: 'approved' })
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(dispatchPlaybook).not.toHaveBeenCalled()
})

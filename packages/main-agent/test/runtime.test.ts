import { writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai'
import { afterEach, expect, it, vi } from 'vitest'
import { createMainAgent, resolveProviderModel } from '../src/index.js'
import { board, memory, root, vault } from './fixture.js'

afterEach(() => { vi.unstubAllEnvs() })

it.each(['anthropic-messages','openai-completions'] as const)('resolves %s keys without including them in the summary', api => {
  const config = { api, baseUrl: 'https://model.test/v1', model: 'model', provider: 'custom' }
  const resolved = resolveProviderModel({...config, apiKey: 'secret://test'}, { HITCH_SECRET_TEST: 'fixture-value' })
  expect(resolved.getApiKey()).toBe('fixture-value')
  expect(resolved.model).toMatchObject({id: 'model', api, baseUrl: config.baseUrl})
  expect(resolved.summary).toEqual({...config, hasApiKey: true})
  expect(resolveProviderModel(config, { HITCH_PROVIDER_API_KEY: '   ' })).toMatchObject({ summary: { ...config, hasApiKey: false } })
  expect(resolveProviderModel(config, {}).getApiKey()).toBeUndefined()
  expect(() => resolveProviderModel({...config, apiKey: 'secret://test'}, {})).toThrow('Missing configured model key')
})

it('configures Pi mode from ProviderConfig and exposes a redacted runtime summary', async () => {
  const faux = createFauxCore({})
  faux.setResponses([fauxAssistantMessage('provider reply')])
  const agent = createMainAgent({
    vault, vaultDir: root, streamFn: faux.streamSimple,
    runtime: { driver: 'pi', provider: { api: 'openai-completions', baseUrl: 'https://model.test/v1', model: 'proxy-model', provider: 'magpie', apiKey: 'secret://proxy' } },
    env: { HITCH_SECRET_PROXY: 'fixture-proxy-secret' },
  })
  expect(agent.getRuntimeInfo()).toEqual({
    driver: 'pi', modelProfile: 'magpie/general-smart',
    provider: { api: 'openai-completions', baseUrl: 'https://model.test/v1', model: 'proxy-model', provider: 'magpie', hasApiKey: true },
  })
  expect(JSON.stringify(agent.getRuntimeInfo())).not.toContain('fixture-proxy-secret')
  expect(await agent.prompt('hello')).toEqual({ text: 'provider reply' })
  await agent.close()
})

it('isolates host provider env credentials and redacts echoed keys from prompt() and getMessages()', async () => {
  const seen: { url: string; auth?: string; apiKey?: string }[] = []
  const server = createServer((req, res) => {
    seen.push({
      url: req.url ?? '',
      auth: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
      apiKey: typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : undefined,
    })
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Authentication failed for explicit-client-canary' } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  vi.stubEnv('OPENAI_API_KEY', 'host-openai-canary')
  vi.stubEnv('ANTHROPIC_API_KEY', 'host-anthropic-canary')
  try {
    for (const [provider, api] of [['openai', 'openai-completions'], ['anthropic', 'anthropic-messages']] as const) {
      const keyless = createMainAgent({
        vault, vaultDir: root, env: {},
        runtime: { driver: 'pi', provider: { provider, api, model: 'offline', baseUrl } },
      })
      const reply = await keyless.prompt('ping')
      expect(reply.errorMessage).toContain('No API key')
      expect(reply.errorMessage).not.toContain('host-openai-canary')
      expect(reply.errorMessage).not.toContain('host-anthropic-canary')
      await keyless.close()
    }
    expect(seen).toHaveLength(0)

    const withKey = createMainAgent({
      vault, vaultDir: root, board, env: {},
      runtime: { driver: 'pi', provider: { provider: 'openai', api: 'openai-completions', model: 'offline', baseUrl, apiKey: 'explicit-client-canary' } },
    })
    const reply = await withKey.prompt('ping')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.auth).toBe('Bearer explicit-client-canary')
    expect(reply.errorMessage).toContain('[REDACTED]')
    expect(reply.errorMessage).not.toContain('explicit-client-canary')
    const historyJson = JSON.stringify(withKey.getMessages())
    expect(historyJson).toContain('[REDACTED]')
    expect(historyJson).not.toContain('explicit-client-canary')
    expect(JSON.stringify(board.events.listAfterSeq({ afterSeq: 0 }))).not.toContain('explicit-client-canary')
    await withKey.close()
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

it.each([true,false])('reuses, resets, aborts and closes an ACP process with approval handler=%s', async withHandler => {
  const file = join(root, 'mock.cjs')
  writeFileSync(file, `const send = frame => console.log(JSON.stringify({jsonrpc:'2.0', ...frame}))
let turn, text, mcps = []
function reply(value) {
  send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:value}}}})
  send({id:turn,result:{stopReason:'end_turn'}})
}
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const f=JSON.parse(line)
 if(f.method==='initialize') send({id:f.id,result:{protocolVersion:1}})
 else if(f.method==='session/new') { mcps = f.params.mcpServers.map(s => s.name); send({id:f.id,result:{sessionId:'s'}}) }
 else if(f.method==='session/prompt') {turn=f.id; text=f.params.prompt[0].text
 if(text==='wait') return
 const toolCall = text === 'noaction' ? {toolCallId:'opaque',title:'Opaque operation'}
   : {toolCallId:'t',title:'Dispatch build',action: text.endsWith('auto') ? 'memory:read' : 'squad:dispatch'}
 send({id:91,method:'session/request_permission',params:{sessionId:'s',toolCall,options:['allow_once','reject_once'].map(kind=>({kind,optionId:kind,name:kind}))}})
 } else if(f.id===91) reply(JSON.stringify({pid:process.pid,text,mcps,choice:f.result.outcome.optionId}))
})`)
  vault.registry.servers.passthrough = { transport: 'stdio', command: 'echo', scope: ['main'], acp_passthrough: true }
  vault.roles.get('main')!.mcps.push({ id: 'passthrough', required: false })
  memory.write('profile.md', 'fixture memory')
  const approve = vi.fn().mockResolvedValueOnce({status:'approved'}).mockResolvedValue({status:'rejected'})
  const agent = createMainAgent({vault, vaultDir: root, board, runtime: {driver:'acp',cliPreset:'codex',command:process.execPath,args:[file]},
    toolApprovalHandler: withHandler ? {requestApproval: approve} : undefined})
  const delta = vi.fn()
  try {
    const first = JSON.parse((await agent.prompt('auto',{onTextDelta:delta})).text)
    expect(first.text).toContain('fixture memory'); expect(first.text).toContain(vault.prompts.get('prompts/main.md'))
    expect(first.mcps).toEqual(['passthrough'])
    expect(first.choice).toBe('allow_once'); expect(delta).toHaveBeenCalledTimes(1); expect(approve).not.toHaveBeenCalled()
    expect(JSON.parse((await agent.prompt('noaction')).text).choice).toBe('reject_once')
    expect(approve).not.toHaveBeenCalled()
    const next = JSON.parse((await agent.prompt('ask')).text)
    expect(next).toMatchObject({pid:first.pid,text:'ask',choice:withHandler?'allow_once':'reject_once'})
    if (withHandler) {
      expect(approve).toHaveBeenCalledWith({
        actionSummary: 'squad:dispatch',
        payload: { toolCallId: 't', action: 'squad:dispatch', title: 'Dispatch build' },
      })
    }
    expect(JSON.parse((await agent.prompt('deny')).text).choice).toBe('reject_once')
    const pending = agent.prompt('wait'); await expect(agent.prompt('parallel')).rejects.toThrow('A prompt is already running')
    agent.abort(); await expect(pending).rejects.toThrow(); expect(() => process.kill(first.pid,0)).toThrow()
    await agent.reset(); expect(agent.getMessages()).toEqual([])
    const fresh = JSON.parse((await agent.prompt('auto')).text); expect(fresh.text).toContain('fixture memory')
    await agent.close(); expect(() => process.kill(fresh.pid,0)).toThrow()
  } finally { await agent.close() }
})

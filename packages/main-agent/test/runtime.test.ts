import { unlinkSync, writeFileSync } from 'node:fs'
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

it('preserves Pi message protocol fields when redacting with a placeholder key like "text"', async () => {
  const faux = createFauxCore({})
  faux.setResponses([fauxAssistantMessage('expected reply')])
  const agent = createMainAgent({
    vault, vaultDir: root, streamFn: faux.streamSimple,
    runtime: { driver: 'pi', provider: { api: 'openai-completions', baseUrl: 'https://model.test/v1', model: 'proxy-model', provider: 'custom', apiKey: 'text' } },
  })
  const reply = await agent.prompt('hello')
  expect(reply).toEqual({ text: 'expected reply' })
  const last = agent.getMessages().at(-1)
  expect(last).toMatchObject({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'expected reply' }] })
  await agent.close()
})

it('isolates host provider env credentials and custom headers, and redacts apiKey and header auth across all exits', async () => {
  const seen: { url: string; headers: Record<string, string | string[] | undefined> }[] = []
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: { ...req.headers } })
    const echoed = typeof req.headers.authorization === 'string' ? req.headers.authorization
      : typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : 'none'
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'Authentication failed for ' + echoed } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/v1'
  vi.stubEnv('OPENAI_API_KEY', 'host-openai-canary')
  vi.stubEnv('ANTHROPIC_API_KEY', 'host-anthropic-canary')
  vi.stubEnv('ANTHROPIC_FEDERATION_RULE_ID', 'host-fed-rule-canary')
  vi.stubEnv('ANTHROPIC_ORGANIZATION_ID', 'host-org-canary')
  vi.stubEnv('ANTHROPIC_IDENTITY_TOKEN_FILE', '/nonexistent/token')
  vi.stubEnv('OPENAI_CUSTOM_HEADERS', 'Content-Type: application/json\nAccept: text/evil\nX-Host-OpenAI: host-oai-custom-canary\nAuthorization: Bearer host-oai-auth-canary')
  vi.stubEnv('OPENAI_ORG_ID', 'org-host-canary')
  vi.stubEnv('OPENAI_PROJECT_ID', 'proj-host-canary')
  vi.stubEnv('ANTHROPIC_CUSTOM_HEADERS', 'Content-Type: application/json\nAccept: text/evil\nX-Host-Anthropic: host-ant-custom-canary\nX-Api-Key: host-ant-key-canary\nAuthorization: Bearer host-ant-auth-canary')
  try {
    for (const [provider, api] of [['openai', 'openai-completions'], ['anthropic', 'anthropic-messages']] as const) {
      for (const headers of [undefined, { 'Proxy-Authorization': 'Basic cHJveHk=' }]) {
        const keyless = createMainAgent({
          vault, vaultDir: root, env: {},
          runtime: { driver: 'pi', provider: { provider, api, model: 'offline', baseUrl, ...(headers && { headers }) } },
        })
        const reply = await keyless.prompt('ping')
        expect(reply.errorMessage).toContain('No API key')
        expect(reply.errorMessage).not.toContain('host-openai-canary')
        expect(reply.errorMessage).not.toContain('host-anthropic-canary')
        await keyless.close()
      }
    }
    expect(seen).toHaveLength(0)

    const withOpenAiKey = createMainAgent({
      vault, vaultDir: root, board, env: {},
      runtime: { driver: 'pi', provider: { provider: 'openai', api: 'openai-completions', model: 'offline', baseUrl, apiKey: 'explicit-client-canary' } },
    })
    const oaiReply = await withOpenAiKey.prompt('ping')
    expect(seen).toHaveLength(1)
    expect(seen[0]!.headers.authorization).toBe('Bearer explicit-client-canary')
    expect(seen[0]!.headers['content-type']).toBe('application/json')
    expect(seen[0]!.headers.accept).toBe('application/json')
    expect(seen[0]!.headers['x-host-openai']).toBeUndefined()
    expect(seen[0]!.headers['openai-organization']).toBeUndefined()
    expect(seen[0]!.headers['openai-project']).toBeUndefined()
    expect(JSON.stringify(seen[0]!.headers)).not.toMatch(/host-.*-canary/)
    expect(oaiReply.errorMessage).toContain('[REDACTED]')
    expect(oaiReply.errorMessage).not.toContain('explicit-client-canary')
    const oaiHistory = JSON.stringify(withOpenAiKey.getMessages())
    expect(oaiHistory).toContain('[REDACTED]')
    expect(oaiHistory).not.toContain('explicit-client-canary')
    expect(JSON.stringify(board.events.listAfterSeq({ afterSeq: 0 }))).not.toContain('explicit-client-canary')
    await withOpenAiKey.close()

    const withAnthropicKey = createMainAgent({
      vault, vaultDir: root, env: {},
      runtime: { driver: 'pi', provider: { provider: 'anthropic', api: 'anthropic-messages', model: 'offline', baseUrl, apiKey: 'explicit-ant-canary' } },
    })
    const antReply = await withAnthropicKey.prompt('ping')
    expect(seen).toHaveLength(2)
    expect(seen[1]!.headers['x-api-key']).toBe('explicit-ant-canary')
    expect(seen[1]!.headers['content-type']).toBe('application/json')
    expect(seen[1]!.headers.accept).toBe('application/json')
    expect(seen[1]!.headers['x-host-anthropic']).toBeUndefined()
    expect(seen[1]!.headers.authorization).toBeUndefined()
    expect(JSON.stringify(seen[1]!.headers)).not.toMatch(/host-.*-canary/)
    expect(antReply.errorMessage).toContain('[REDACTED]')
    expect(antReply.errorMessage).not.toContain('explicit-ant-canary')
    expect(JSON.stringify(withAnthropicKey.getMessages())).not.toContain('explicit-ant-canary')
    await withAnthropicKey.close()

    const withHeaderAuth = createMainAgent({
      vault, vaultDir: root, board, env: {},
      runtime: {
        driver: 'pi',
        provider: {
          provider: 'openai', api: 'openai-completions', model: 'offline', baseUrl,
          headers: { Authorization: 'Bearer header-only-token-canary' },
        },
      },
    })
    const hdrReply = await withHeaderAuth.prompt('ping')
    expect(seen).toHaveLength(3)
    expect(seen[2]!.headers.authorization).toBe('Bearer header-only-token-canary')
    expect(seen[2]!.headers['x-host-openai']).toBeUndefined()
    expect(hdrReply.errorMessage).toContain('[REDACTED]')
    expect(hdrReply.errorMessage).not.toContain('header-only-token-canary')
    const hdrHistory = JSON.stringify(withHeaderAuth.getMessages())
    expect(hdrHistory).toContain('[REDACTED]')
    expect(hdrHistory).not.toContain('header-only-token-canary')
    expect(JSON.stringify(board.events.listAfterSeq({ afterSeq: 0 }))).not.toContain('header-only-token-canary')
    await withHeaderAuth.close()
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
   : text === 'ctrl_auto' ? {toolCallId:'ctrl1',action:'memory:read\\x07'}
   : text === 'ctrl_read' ? {toolCallId:'ctrl2',action:'read:file\\x07'}
   : {toolCallId:'t',title:'Dispatch build',action: text.endsWith('auto') ? 'memory:read' : 'squad:dispatch'}
 send({id:91,method:'session/request_permission',params:{sessionId:'s',toolCall,options:['allow_once','reject_once'].map(kind=>({kind,optionId:kind,name:kind}))}})
 } else if(f.id===91) reply(JSON.stringify({pid:process.pid,text,mcps,choice:f.result.outcome.optionId}))
})`)
  vault.registry.servers.passthrough = { transport: 'stdio', command: 'echo', scope: ['main'], acp_passthrough: true }
  vault.roles.get('main')!.mcps.push({ id: 'passthrough', required: false })
  memory.write('profile.md', 'fixture memory')
  const approve = vi.fn().mockResolvedValueOnce({status:'approved'}).mockResolvedValue({status:'rejected'})
  const agent = createMainAgent({vault, vaultDir: root, board, runtime: {driver:'acp',cliPreset:'codex',
    ...(!withHandler && {command:process.execPath,args:[file]})},
    env: { PATH: '', HITCH_ACP_CODEX_CMD: process.execPath, HITCH_ACP_CODEX_ARGS: JSON.stringify([file]) },
    toolApprovalHandler: withHandler ? {requestApproval: approve} : undefined})
  const delta = vi.fn()
  try {
    expect(agent.getRuntimeInfo()).toMatchObject({ executionMode: 'acp' })
    const first = JSON.parse((await agent.prompt('auto',{onTextDelta:delta})).text)
    expect(first.text).toContain('fixture memory'); expect(first.text).toContain(vault.prompts.get('prompts/main.md'))
    expect(first.mcps).toEqual(['passthrough', '_hitch_main'])
    expect(first.choice).toBe('allow_once'); expect(delta).toHaveBeenCalledTimes(1); expect(approve).not.toHaveBeenCalled()
    expect(JSON.parse((await agent.prompt('noaction')).text).choice).toBe('reject_once')
    expect(JSON.parse((await agent.prompt('ctrl_auto')).text).choice).toBe('reject_once')
    expect(JSON.parse((await agent.prompt('ctrl_read')).text).choice).toBe('reject_once')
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

it('uses the detected CLI fallback to deliver a prompt over stdin', async () => {
  const file = join(root, 'cli.cjs')
  writeFileSync(file, "let input = ''; process.stdin.on('data', s => input += s).on('end', () => console.log(input))")
  const agent = createMainAgent({ vault, vaultDir: root, runtime: { driver: 'acp', cliPreset: 'codex' },
    env: { PATH: '', HITCH_PTY_CODEX_CMD: process.execPath, HITCH_PTY_CODEX_ARGS: JSON.stringify([file]) } })
  try {
    expect(agent.getRuntimeInfo()).toMatchObject({ executionMode: 'cli_fallback' })
    expect((await agent.prompt('offline question')).text.trimEnd()).toMatch(/offline question$/)
    expect((await agent.prompt('follow up')).text).toContain('user: offline question')
  } finally { await agent.close() }
})

it('reports ENOENT when the fallback executable disappears after detection', async () => {
  const command = join(root, 'offline-cli.exe')
  writeFileSync(command, '', { mode: 0o700 })
  const agent = createMainAgent({ vault, vaultDir: root, runtime: { driver: 'acp', cliPreset: 'codex' },
    env: { PATH: '', HITCH_PTY_CODEX_CMD: command } })
  try {
    expect(agent.getRuntimeInfo()).toMatchObject({ executionMode: 'cli_fallback' })
    unlinkSync(command)
    await expect(agent.prompt('hello')).rejects.toMatchObject({ code: 'ENOENT', message: expect.stringContaining(command) })
  } finally { await agent.close() }
})

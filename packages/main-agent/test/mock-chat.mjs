import { createInterface } from 'node:readline'
const send = frame => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }))
let sessionId, server, cwd, current, loaded = false
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: process.argv.includes('load') } } })
  if (method === 'session/new' || method === 'session/load') {
    if (method === 'session/load' && process.argv.includes('expired')) {
      send({ id, error: { code: -32001, message: 'expired session' } }); continue
    }
    loaded = method === 'session/load'
    sessionId = params.sessionId ?? String(process.pid)
    cwd = params.cwd
    server = params.mcpServers.find(item => item.name === '_hitch_main')
    send({ id, result: { sessionId } })
  }
  if (method === 'session/set_mode' || method === 'session/set_model') send({ id, result: {} })
  if (method === 'session/cancel') send({ id: current, result: { stopReason: 'cancelled' } })
  if (method !== 'session/prompt') continue
  current = id
  const text = params.prompt[0].text
  const chunk = value => send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } } } })
  // End outside the token alphabet so the streaming redactor can publish the entire stalled chunk.
  if (text.endsWith('wait')) { chunk('partial.'); continue }
  if (text.endsWith('echo-bearer')) {
    const value = server.headers[0].value
    chunk(value.slice(0, 14)); chunk(value.slice(14))
  } else if (text.endsWith('tools')) {
    for (const [name, args] of [['memory_write', { path: 'note', content: 'fruit' }], ['memory_search', { query: 'fruit' }],
      ['squad_dispatch_playbook', { playbookId: 'demo', title: 'Demo', goalMd: 'go' }]]) {
      const response = await fetch(server.url, { method: 'POST', headers: { Authorization: server.headers[0].value,
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
      const { result } = await response.json()
      chunk(result.content[0].text)
      if (result.isError) break
    }
  } else chunk(JSON.stringify({ pid: process.pid, text, cwd, loaded, main: !!server }))
  send({ id, result: { stopReason: 'end_turn' } })
}

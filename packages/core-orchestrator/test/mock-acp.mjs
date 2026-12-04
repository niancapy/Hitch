import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'

const sessionId = 'local-session'
let endpoint, permissionReply
const send = fields => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
const update = update => send({ method: 'session/update', params: { sessionId, update } })
async function tool(name, args) {
  const response = await fetch(endpoint.url, { method: 'POST', headers: {
    ...Object.fromEntries(endpoint.headers.map(({ name, value }) => [name, value])),
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
  }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })
  const frame = await response.json()
  if (!response.ok || frame.error || frame.result.isError) throw new Error('MCP failed: ' + name)
  return JSON.parse(frame.result.content[0].text)
}
async function receive({ method, id, result, params }) {
  if (id === 'permission') return permissionReply(result.outcome.optionId)
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1 } })
  if (method === 'session/new') {
    endpoint = params.mcpServers.find(server => server.name === '_hitch_blackboard')
    process.chdir(params.cwd)
    return send({ id, result: { sessionId } })
  }
  if (method !== 'session/prompt') return
  const mode = process.env.HITCH_TEST_MODE
  if (mode === 'timeout_sec') return
  if (mode === 'max_turns') {
    for (let i = 0; i < 3; i++) update({ sessionUpdate: 'tool_call', toolCallId: String(i), title: 'local read' })
    return
  }
  if (mode === 'max_cost_usd') {
    for (let i = 0; i < 2; i++) update({ sessionUpdate: 'usage_update', used: 10, size: 100, cost_usd: 0.6 })
    return
  }
  const { task, artifacts } = await tool('blackboard_get_context', {})
  const kind = { plan: 'plan', code: 'diff_summary', implement: 'diff_summary', review: 'review_report' }[task.current_stage]
  const previous = artifacts.find(item => item.kind === 'plan')
  if (previous) await tool('blackboard_read_artifact', { artifact_id: previous.id })
  if (task.current_stage === 'plan' && previous && !params.prompt[0].text.includes('add tests'))
    throw new Error('Missing decision note')
  if (task.current_stage === 'code') {
    const permission = new Promise(resolve => { permissionReply = resolve })
    send({ id: 'permission', method: 'session/request_permission', params: { sessionId,
      toolCall: { toolCallId: 't', action: 'shell:pnpm verify' },
      options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] } })
    if (await permission !== 'once') throw new Error('Permission rejected')
    writeFileSync('code.txt', 'implementation')
  }
  if (task.current_stage === 'implement') writeFileSync('implementation.js', 'export const implemented = true')
  const revise = mode === 'revise_once' && task.current_stage === 'review' && !artifacts.some(a => a.kind === 'review_report')
  await tool('blackboard_write_artifact', { kind, title: kind, content_md: kind + ' content' })
  await tool('blackboard_signal_stage', { outcome: revise ? 'blocked' : 'ready_for_next', summary: kind })
  send({ id, result: { stopReason: 'end_turn' } })
}
createInterface({ input: process.stdin }).on('line', line => receive(JSON.parse(line)).catch(error => {
  console.error(error.message)
  process.exit(1)
}))

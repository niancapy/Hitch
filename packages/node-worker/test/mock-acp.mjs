import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'

const send = fields => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } })
  if (method === 'session/new') {
    process.chdir(params.cwd)
    send({ id, result: { sessionId: 'fixture' } })
  }
  if (method === 'session/prompt') {
    writeFileSync('process-id', String(process.pid))
    send({ method: 'session/update', params: { sessionId: 'fixture',
      update: { sessionUpdate: 'usage_update', used: 1, size: 10, cost_usd: 0.2 } } })
    if (!params.prompt[0].text.includes('wait-forever')) send({ id, result: { stopReason: 'end_turn' } })
  }
}

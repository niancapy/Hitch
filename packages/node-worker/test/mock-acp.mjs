import { createInterface } from 'node:readline'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const send = fields => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params } = JSON.parse(line)
  if (method === process.env.HITCH_TEST_ACP_STALL) continue
  if (method === 'initialize') send({ id, result: { protocolVersion: 1 } })
  if (method === 'session/new') {
    process.chdir(params.cwd)
    send({ id, result: { sessionId: 'fixture' } })
  }
  if (method === 'session/prompt') {
    writeFileSync('process-id', String(process.pid))
    const text = params.prompt[0].text
    if (text.includes('fixture-large-diff')) {
      for (let i = 0; i < 5000; i++) writeFileSync('change-' + 'x'.repeat(110) + '-' + i, 'example')
    }
    const missingUsd = text.includes('unknown-cost')
    const update = { sessionUpdate: 'usage_update', used: 1, size: 10, ...(!missingUsd && { cost_usd: 0.2 }) }
    const usage = () => send({ method: 'session/update', params: { sessionId: 'fixture', update } })
    usage()
    if (missingUsd) usage()
    if (text.includes('fixture-commit')) {
      writeFileSync('prompt.txt', text)
      const git = (...args) => execFileSync('git', args, { timeout: 5000 })
      git('add', '.')
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture')
    }
    if (!text.includes('wait-forever')) {
      const reason = ['refusal', 'cancelled'].find(value => text.includes('fixture-' + value))
      send({ id, result: { stopReason: reason ?? 'end_turn' } })
    }
  }
}

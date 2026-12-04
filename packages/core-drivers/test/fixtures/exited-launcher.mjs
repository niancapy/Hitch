import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

if (process.argv[3] === 'acp') {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id } = JSON.parse(line)
    if (method === 'session/prompt') break
    const result = method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'fixture' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
}
const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { stdio: ['ignore', 'inherit', 'inherit'] })
writeFileSync(process.argv[2], `${process.pid} ${child.pid}`)
child.unref()
process.exit(0)

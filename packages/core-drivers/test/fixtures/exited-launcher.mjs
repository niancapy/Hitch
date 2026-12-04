import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

const acp = process.argv[3] === 'acp'
if (acp) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id } = JSON.parse(line)
    if (method === 'session/prompt') break
    const result = method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'fixture' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
}
const pidFile = process.argv[2]
const childScript = [
  "const { renameSync, writeFileSync } = require('node:fs');",
  acp ? '' : "process.stdout.write('ready\\n');",
  "writeFileSync(process.argv[1] + '.tmp', `${process.argv[2]} ${process.pid}`);",
  "renameSync(process.argv[1] + '.tmp', process.argv[1]);",
  'setTimeout(() => {}, 12000);',
].join(' ')
const child = spawn(process.execPath, ['-e', childScript, pidFile, String(process.pid)], {
  stdio: ['ignore', 1, 2],
})
const wait = setInterval(() => {
  if (!existsSync(pidFile)) return
  clearInterval(wait)
  child.unref()
  process.exit(0)
}, 10)

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

const pidFile = process.argv[2]
const acp = process.argv[3] === 'acp'
const childScript = [
  "const { renameSync, writeFileSync } = require('node:fs');",
  acp ? '' : "process.stdout.write('ready\\n');",
  "writeFileSync(process.argv[1] + '.tmp', `${process.argv[2]} ${process.pid}`);",
  "renameSync(process.argv[1] + '.tmp', process.argv[1]);",
  'setTimeout(() => {}, 12000);',
].join(' ')

async function spawnHolder() {
  const child = spawn(process.execPath, ['-e', childScript, pidFile, String(process.pid)], {
    detached: process.platform === 'win32',
    windowsHide: true,
    stdio: ['ignore', 1, 2],
  })
  await new Promise(resolve => {
    const wait = setInterval(() => {
      if (!existsSync(pidFile)) return
      clearInterval(wait)
      resolve()
    }, 10)
  })
  child.unref()
}

if (acp) {
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id } = JSON.parse(line)
    if (method === 'session/prompt') break
    if (method === 'session/new') await spawnHolder()
    const result = method === 'initialize' ? { protocolVersion: 1 } : { sessionId: 'fixture' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  }
  process.exit(0)
}

await spawnHolder()
process.exit(0)

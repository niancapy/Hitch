import { dirname, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Client } from './client.js'
import { defaultServicePort, service, serviceUrl } from './service.js'
import { runUpdate } from './update.js'

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true,
    options: { json: { type: 'boolean' }, check: { type: 'boolean' }, yes: { type: 'boolean' }, restart: { type: 'boolean' },
      'target-server-dir': { type: 'string' }, 'expected-pid': { type: 'string' },
      'expected-instance': { type: 'string' }, 'require-idle': { type: 'boolean' } } })
  const [action] = positionals
  if (!action || positionals.length !== 1 || !['start', 'stop', 'status', 'ensure', 'check-upgrade', 'update'].includes(action))
    throw new Error('Usage: service.js start|stop|status|ensure|check-upgrade|update [--target-server-dir <path>] [--json] [--check] [--yes] [--restart] [--expected-pid <pid>] [--expected-instance <id>] [--require-idle]')
  const pid = values['expected-pid']
  const instance = values['expected-instance']
  const idle = values['require-idle']
  if (action !== 'stop' && (pid !== undefined || instance !== undefined || idle))
    throw new Error('Stop conditions require the stop command')
  if (pid !== undefined && (!/^[1-9]\d*$/.test(pid) || !Number.isSafeInteger(Number(pid))))
    throw new Error('Invalid expected PID')
  if (instance !== undefined && !instance.trim()) throw new Error('Invalid expected instance')
  const mode = process.env.HITCH_MODE ?? 'dev'
  if (mode !== 'dev' && mode !== 'prod') throw new Error('Invalid HITCH_MODE')
  const value = process.env.HITCH_PORT ?? String(defaultServicePort(mode))
  const port = Number(value)
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error('Invalid HITCH_PORT')

  const target = values['target-server-dir'] ?? process.env.HITCH_TARGET_SERVER_DIR
  if (target !== undefined && !target.trim()) throw new Error('Invalid target server directory')
  const serverDir = target ? resolve(target) : import.meta.dirname
  process.env.HITCH_SERVER_DIR = serverDir
  if (action === 'update') {
    if (target) process.env.HITCH_INSTALL_ROOT = dirname(serverDir)
    await runUpdate({ serverDir, component: 'server', check: !!values.check, yes: !!values.yes,
      // The installer starts the updated server. Restarting service.js itself would only print its usage.
      restart: false, json: !!values.json })
    return
  }
  const client = new Client(serviceUrl(port))
  let result = await service(action, serverDir, mode, port, client, process.env.HITCH_AUTH_TOKEN, false, false,
    { expectedPid: pid === undefined ? undefined : Number(pid), expectedInstance: instance, requireIdle: idle })
  // install-linux.sh matches the complete stopped JSON string.
  if (process.platform === 'linux' && !target && action === 'check-upgrade' && 'status' in result && result.status === 'stopped')
    result = { status: 'stopped' }
  console.log(JSON.stringify(result, null, values.json ? undefined : 2))
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

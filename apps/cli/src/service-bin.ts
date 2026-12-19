import { parseArgs } from 'node:util'
import { Client } from './client.js'
import { defaultServicePort, service, serviceUrl } from './service.js'

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { json: { type: 'boolean' } } })
  const [action] = positionals
  if (!action || positionals.length !== 1 || !['start', 'stop', 'status', 'ensure', 'check-upgrade'].includes(action))
    throw new Error('Usage: service.js start|stop|status|ensure|check-upgrade [--json]')
  const mode = process.env.HITCH_MODE ?? 'dev'
  if (mode !== 'dev' && mode !== 'prod') throw new Error('Invalid HITCH_MODE')
  const value = process.env.HITCH_PORT ?? String(defaultServicePort(mode))
  const port = Number(value)
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) throw new Error('Invalid HITCH_PORT')

  process.env.HITCH_SERVER_DIR = import.meta.dirname
  const client = new Client(serviceUrl(port))
  const result = await service(action, import.meta.dirname, mode, port, client, process.env.HITCH_AUTH_TOKEN)
  console.log(JSON.stringify(result, null, values.json ? undefined : 2))
}

main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

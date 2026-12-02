import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const [url, name, args] = process.argv.slice(2)
const client = new Client({ name: 'blackboard-test', version: '1' })
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: 'Bearer ' + process.env.HITCH_TEST_TOKEN } },
  }))
  const response = await client.callTool({ name, arguments: JSON.parse(args) })
  process.stdout.write(JSON.stringify(response))
} finally { await client.close() }

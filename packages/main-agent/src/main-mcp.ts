import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { createMainAgentTools, type MainAgentToolsOptions } from './tools.js'

export async function startMainAgentMcpServer(options: MainAgentToolsOptions,
  { host = '127.0.0.1', port = 0, getSignal }: { host?: string; port?: number; getSignal?: () => AbortSignal | undefined } = {}) {
  if (!['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Main MCP requires loopback')
  const tools = createMainAgentTools(options)
  const shutdown = new AbortController()
  let token = randomBytes(24).toString('base64url')
  const http = createServer(async (req, res) => {
    if (!token || req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end(); return
    }
    if (req.url !== '/mcp') { res.writeHead(404).end(); return }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
    const mcp = new McpServer({ name: '_hitch_main', version: '1.0.0' })
    const turn = getSignal?.()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    try {
      for (const tool of tools) {
        mcp.registerTool(tool.name, { description: tool.description, inputSchema: tool.schema }, async (args, extra) => {
          if (getSignal && !turn) throw new Error('No active turn')
          const signal = AbortSignal.any([shutdown.signal, extra.signal, ...(turn ? [turn] : [])])
          const result = await tool.execute(tool.name, args, signal)
          return { content: result.content.filter(block => block.type === 'text') }
        })
      }
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    } catch {
      if (!res.headersSent) res.writeHead(500)
      res.end('Main MCP request failed')
    } finally { await mcp.close() }
  })
  http.requestTimeout = 30_000
  http.listen(port, host)
  await once(http, 'listening')
  const address = http.address() as AddressInfo
  let closing: Promise<void> | undefined
  return { port: address.port, token, url: `http://${address.family === 'IPv6' ? '[::1]' : address.address}:${address.port}/mcp`,
    close() {
      token = ''
      shutdown.abort()
      return closing ??= new Promise<void>((resolve, reject) => {
        http.close(error => error ? reject(error) : resolve())
        http.closeAllConnections()
      })
    } }
}

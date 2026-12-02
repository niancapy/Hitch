import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { ArtifactKindSchema } from '@hitch/shared'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import type { Blackboard } from './index.js'

const scopeSchema = z.strictObject({ taskId: z.string(), runId: z.string(), roleId: z.string() })
type Scope = z.infer<typeof scopeSchema>
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })

function scopedServer(board: Blackboard, { taskId, runId, roleId }: Scope) {
  const server = new McpServer({ name: '_hitch_blackboard', version: '1.0.0' })
  server.registerTool('blackboard_get_context', { inputSchema: z.strictObject({}) }, () => {
    const artifacts = ArtifactKindSchema.options.flatMap(kind => {
      const latest = board.artifacts.getLatestByKind(taskId, kind)
      return latest ? [{ id: latest.id, kind, version: latest.version, title: latest.title }] : []
    })
    return result({ task: board.tasks.getById(taskId), artifacts })
  })
  server.registerTool('blackboard_read_artifact', { inputSchema: z.strictObject({ artifact_id: z.string() }) }, ({ artifact_id }) => {
    const artifact = board.artifacts.getById(artifact_id)
    if (artifact?.task_id !== taskId) throw new Error('Artifact not found in this task')
    return result(artifact)
  })
  server.registerTool('blackboard_write_artifact', { inputSchema: z.strictObject({
    kind: ArtifactKindSchema, title: z.string(), content_md: z.string(), metadata: z.record(z.string(), z.json()).optional(),
  }) }, ({ metadata, ...data }) => result(board.artifacts.write({ ...data, task_id: taskId, run_id: runId,
    created_by_role: roleId, metadata_json: metadata === undefined ? null : JSON.stringify(metadata) })))
  server.registerTool('blackboard_signal_stage', { inputSchema: z.strictObject({
    outcome: z.enum(['ready_for_next', 'needs_human_input', 'blocked']), summary: z.string(),
  }) }, data => result(board.events.append({ task_id: taskId, run_id: runId,
    event_type: 'stage_signal', payload_json: JSON.stringify({ ...data, role_id: roleId }) })))
  return server
}

/** A caller issues an in-memory Bearer for a single Run and revokes it after use.
 * The same credential authenticates every HTTP request from initialize through tool calls.
 * Closing this service invalidates all credentials. */
export async function startBlackboardMcpServer(board: Blackboard, { host = '127.0.0.1', port = 0 } = {}) {
  const tokens = new Map<string, Scope>()
  const http = createServer(async (req, res) => {
    const bearer = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(req.headers.authorization ?? '')
    const scope = tokens.get(bearer?.[1] ?? '')
    if (!scope) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end(); return }
    if (req.url !== '/mcp') { res.writeHead(404).end(); return }
    if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }).end(); return }
    const mcp = scopedServer(board, scope)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    try {
      await mcp.connect(transport)
      await transport.handleRequest(req, res)
    } catch (error) {
      if (!res.headersSent) res.writeHead(500)
      res.end(error instanceof Error ? error.message : 'MCP request failed')
    } finally { await mcp.close() }
  })
  http.requestTimeout = 30_000
  http.listen(port, host)
  await once(http, 'listening')
  const address = http.address() as AddressInfo
  return {
    port: address.port, url: `http://${address.family === 'IPv6' ? '[' + address.address + ']' : address.address}:${address.port}/mcp`,
    issueToken(data: Scope) {
      const scope = scopeSchema.parse(data)
      const run = board.runs.getById(scope.runId)
      if (!run || run.task_id !== scope.taskId || run.role_id !== scope.roleId) throw new Error('Run scope mismatch')
      const token = randomBytes(32).toString('base64url')
      tokens.set(token, scope)
      return token
    },
    revokeToken(token: string) { tokens.delete(token) },
    async close() {
      tokens.clear()
      const closed = new Promise<void>((resolve, reject) => http.close(error => error ? reject(error) : resolve()))
      http.closeAllConnections()
      await closed
    },
  }
}

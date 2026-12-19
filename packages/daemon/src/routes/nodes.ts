import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import { body, checkMethod, HttpError, json, pathId } from '../http.js'
import { heartbeat, registration, type NodeRegistry } from '../node-registry.js'
import type { RemoteJobs } from '../remote-jobs.js'

export async function nodeRoute(req: IncomingMessage, res: ServerResponse, path: string,
  queries: Record<string, string>, nodes: NodeRegistry, remoteJobs: RemoteJobs) {
  const beat = /^\/api\/nodes\/([^/]+)\/heartbeat$/.exec(path)
  const action = /^\/api\/nodes\/([^/]+)\/(unregister|jobs\/claim)$/.exec(path)
  const report = /^\/api\/nodes\/([^/]+)\/jobs\/([a-zA-Z0-9_-]+)\/(events|complete)$/.exec(path)
  const remoteJob = /^\/api\/nodes\/jobs\/([^/]+)$/.exec(path)
  checkMethod(req, res, !!remoteJob, !!(beat || action || report || path === '/api/nodes/register' || path === '/api/nodes/jobs'))
  z.strictObject({}).parse(queries)
  const input = req.method === 'POST' ? await body(req) : undefined
  if (remoteJob && req.method === 'GET') return json(res, remoteJobs.get(pathId(remoteJob)))
  if (beat || action || report || path === '/api/nodes/register') remoteJobs.expire()
  if (report) return json(res, remoteJobs.report(pathId(report), report[2]!, report[3]!, input))
  if (action) {
    z.strictObject({}).parse(input)
    const id = pathId(action)
    if (action[2] === 'jobs/claim') return json(res, remoteJobs.claim(id))
    if (id === 'local') throw new HttpError(409, 'Local node is managed by daemon')
    if (!nodes.unregister(id)) throw new HttpError(404, 'Unknown node')
    remoteJobs.offline(id)
    return json(res, { ok: true })
  }
  if (path === '/api/nodes/jobs') return json(res, remoteJobs.enqueue(input), 202)
  if (beat) {
    const id = pathId(beat)
    const data = heartbeat.parse(input)
    if (!nodes.list().some(n => n.id === id)) throw new HttpError(404, 'Unknown node')
    if (data.activeJobIds) remoteJobs.reconcile(id, data.activeJobIds)
    return json(res, nodes.heartbeat(id, data))
  }
  return json(res, nodes.register(registration.parse(input)))
}

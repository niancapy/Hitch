import type { IncomingMessage, ServerResponse } from 'node:http'

export class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

export function pathId(match: RegExpExecArray) {
  try { return decodeURIComponent(match[1]!) }
  catch { throw new HttpError(400, 'Invalid path parameter encoding') }
}

export async function body(req: IncomingMessage, optional = false) {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 1024 * 1024) { req.resume(); throw new HttpError(413, 'Request body exceeds 1 MiB') }
    chunks.push(chunk)
  }
  if (optional && !size) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString()) as unknown }
  catch { throw new HttpError(400, 'Invalid JSON') }
}
export function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
}

export function checkMethod(req: IncomingMessage, res: ServerResponse, acceptsGet: boolean, acceptsPost: boolean) {
  if (!acceptsGet && !acceptsPost) throw new HttpError(404, 'Unknown route')
  if (!(req.method === 'GET' && acceptsGet || req.method === 'POST' && acceptsPost)) {
    const allow = [acceptsGet && 'GET', acceptsPost && 'POST'].filter(Boolean).join(', ')
    res.setHeader('Allow', allow)
    throw new HttpError(405, 'Expected ' + allow)
  }
}

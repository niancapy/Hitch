import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import type { ServerResponse } from 'node:http'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import { HttpError } from './remote-jobs.js'

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain', '.json': 'application/json',
  '.map': 'application/json', '.webmanifest': 'application/manifest+json',
}
const missing = (e: unknown) => ['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
function checkInside(root: string, target: string) {
  const path = relative(root, target)
  if (isAbsolute(path) || path.split(sep).some(segment => segment.startsWith('.'))) throw new HttpError(403, 'Forbidden file')
}
async function openFile(root: string, path: string) {
  const target = await realpath(join(root, path))
  checkInside(root, target)
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (process.platform === 'linux') checkInside(root, await realpath('/proc/self/fd/' + file.fd))
    const opened = await file.stat()
    if (process.platform !== 'linux') {
      const current = await realpath(target)
      checkInside(root, current)
      const expected = await stat(current)
      if (opened.dev !== expected.dev || opened.ino !== expected.ino) throw new HttpError(403, 'File changed')
    }
    if (!opened.isFile()) throw new HttpError(404, 'Expected a regular file')
    return { file, size: opened.size }
  } catch (error) { await file.close(); throw error }
}

export async function serveWeb(dir: string, raw: string, method: string | undefined, res: ServerResponse) {
  if (method !== 'GET' && method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD')
    throw new HttpError(405, 'Expected GET or HEAD')
  }
  let path: string
  try { path = decodeURIComponent(raw) } catch { throw new HttpError(400, 'Invalid path encoding') }
  if (!path.startsWith('/') || /[\\\0]/.test(path) || path.split('/').some(segment => segment.startsWith('.'))) {
    throw new HttpError(403, 'Forbidden path')
  }
  let root, index
  try {
    root = await realpath(dir)
    index = await openFile(root, 'index.html')
  } catch (error) {
    if (missing(error)) throw new HttpError(503, 'Web build unavailable. Run pnpm build.')
    throw error
  }
  let asset = index
  try {
    if (path !== '/' && path !== '/index.html') {
      try { asset = await openFile(root, path) } catch (error) {
        if (!missing(error)) throw error
        if (extname(path) || path.startsWith('/assets/')) throw new HttpError(404, 'File not found')
      }
    }
    const type = asset === index ? '.html' : extname(path).toLowerCase()
    const data = method === 'GET' ? await asset.file.readFile() : undefined
    res.writeHead(200, { 'Content-Type': mime[type] ?? 'application/octet-stream', 'Content-Length': data?.length ?? asset.size,
      'Cache-Control': asset !== index && /^\/assets\/.+-[\w-]{8,}\./.test(path) ? 'public, max-age=31536000, immutable' : 'no-cache' }).end(data)
  } finally {
    await Promise.all(asset === index ? [index.file.close()] : [index.file.close(), asset.file.close()])
  }
}

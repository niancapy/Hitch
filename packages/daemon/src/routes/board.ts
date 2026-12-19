import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'
import { BoardCardInputSchema, BotInputSchema, BotSchema } from '@hitch/shared'
import { z } from 'zod'
import { cardAction, type TaskBoard } from '../board.js'
import { body, checkMethod, HttpError, json, pathId } from '../http.js'

export async function boardRoute(req: IncomingMessage, res: ServerResponse, path: string, queries: Record<string, string>,
  board: TaskBoard, projectRoot: (path: string) => Promise<string>) {
  const bot = /^\/api\/bots\/([^/]+)$/.exec(path)
  const card = /^\/api\/board\/cards\/([^/]+)$/.exec(path)
  checkMethod(req, res, path === '/api/board', !!bot || !!card || path === '/api/board/cards' || path === '/api/bots')
  z.strictObject({}).parse(queries)
  if (req.method === 'GET') return json(res, board.data())
  const input = await body(req)
  if (card) return json(res, board.move(pathId(card), cardAction.parse(input)))
  const resolve = (path: string) => {
    if (!isAbsolute(path)) throw new HttpError(400, '请使用服务端的绝对路径')
    return projectRoot(path)
  }
  if (path === '/api/board/cards') {
    const data = BoardCardInputSchema.parse(input)
    return json(res, board.create({ ...data, repo_path: await resolve(data.repo_path) }), 201)
  }
  const { version, ...data } = bot ? BotSchema.omit({ id: true }).parse(input)
    : { ...BotInputSchema.parse(input), version: undefined }
  const projects: string[] = []
  for (const project of data.projects) projects.push(await resolve(project))
  const saved = board.saveBot({ ...data, projects }, bot ? { id: pathId(bot), version: version! } : undefined)
  return json(res, saved, bot ? 200 : 201)
}

import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute, parse } from 'node:path'
import { BoardCardInputSchema, BotInputSchema, BotSchema } from '@hitch/shared'
import { z } from 'zod'
import { cardAction, type TaskBoard } from '../board.js'
import { body, checkMethod, HttpError, json, pathId } from '../http.js'

// Windows also considers paths rooted on the current drive absolute.
export const absoluteProject = z.string().refine(path =>
  isAbsolute(path) && (process.platform !== 'win32' || parse(path).root.length > 1), 'cwd must be an absolute path')

export async function boardRoute(req: IncomingMessage, res: ServerResponse, path: string, queries: Record<string, string>,
  board: TaskBoard, projectRoot: (path: string) => Promise<string>) {
  const bot = /^\/api\/bots\/([^/]+)$/.exec(path)
  const card = /^\/api\/board\/cards\/([^/]+)$/.exec(path)
  checkMethod(req, res, path === '/api/board', !!bot || !!card || path === '/api/board/cards' || path === '/api/bots')
  z.strictObject({}).parse(queries)
  if (req.method === 'GET') return json(res, board.data())
  const input = await body(req)
  if (card) return json(res, board.move(pathId(card), cardAction.parse(input)))
  if (path === '/api/board/cards') {
    const data = BoardCardInputSchema.parse(input)
    return json(res, board.create({ ...data, repo_path: await projectRoot(absoluteProject.parse(data.repo_path)) }), 201)
  }
  const { version, ...data } = bot ? BotSchema.omit({ id: true }).parse(input)
    : { ...BotInputSchema.parse(input), version: undefined }
  const projects: string[] = []
  for (const project of data.projects) projects.push(await projectRoot(absoluteProject.parse(project)))
  if (new Set(projects).size !== projects.length) throw new HttpError(400, '这些路径对应同一个 Git 项目，请移除重复项')
  const saved = board.saveBot({ ...data, projects }, bot ? { id: pathId(bot), version: version! } : undefined)
  return json(res, saved, bot ? 200 : 201)
}

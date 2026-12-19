import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import { CliPresetSchema, PromptDeliveryModeSchema, generateId, type DetectedAcpPreset } from '@hitch/shared'
import type { Vault } from '@hitch/core-assets'
import type { Blackboard } from '@hitch/core-blackboard'
import { detectHerdrCli } from '@hitch/core-drivers'
import type { MainAgentSessionManager } from '@hitch/main-agent'
import { seq } from '../event-stream.js'
import { HttpError, json, pathId } from '../http.js'

const nonempty = z.string().min(1)

export async function chatRoute(res: ServerResponse, method: string, match: RegExpExecArray,
  queries: Record<string, string>, input: unknown,
  { repo, chats, vault, detectedPresets, env, switching }: {
    repo: Blackboard['chatSessions']; chats: MainAgentSessionManager; vault: Vault
    detectedPresets: DetectedAcpPreset[]; env?: NodeJS.ProcessEnv; switching: boolean
  }) {
  const action = match[2]
  const field = nonempty.trim().min(1)
  if (!match[1]) {
    if (method === 'GET') {
      const { includeArchived } = z.strictObject({ includeArchived: z.enum(['true', 'false']).optional() }).parse(queries)
      return json(res, repo.list({ includeArchived: includeArchived === 'true' }).map(({ queued_prompts_json, ...session }) =>
        ({ ...session, queued_count: JSON.parse(queued_prompts_json).length })))
    }
    if (method !== 'POST') throw new HttpError(405, 'Expected GET or POST')
    const { herdr, ...data } = z.strictObject({ title: field.optional(), cwd: nonempty.optional(), roleId: field.optional(), herdr: z.boolean().optional(),
      driver: z.enum(['pi', 'acp']).optional(), cliPreset: CliPresetSchema.optional() }).parse(input)
    if (data.cliPreset && !detectedPresets.some(item => item.preset === data.cliPreset)) throw new HttpError(400, 'Unknown preset')
    if (herdr) {
      if (!data.cliPreset || !vault.acps?.providers[data.cliPreset]?.fallback) throw new HttpError(400, 'Expected a registered CLI fallback')
      const detected = detectHerdrCli(env)
      if (!detected.available) throw new HttpError(503, detected.reason!)
    }
    try { return json(res, chats.createSession({ ...data, id: herdr ? 'hc-' + generateId() : undefined }), 201) }
    catch (error) {
      if (error instanceof Error && (['Unknown role', 'Invalid cwd', 'Invalid engine'].includes(error.message) ||
        ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ERR_INVALID_ARG_VALUE'].includes(String((error as NodeJS.ErrnoException).code))))
        throw new HttpError(400, 'Invalid role, engine or inaccessible cwd')
      throw error
    }
  }
  const id = pathId(match)
  const session = repo.getById(id)
  if (!session) throw new HttpError(404, 'Unknown session')
  if (!action && method === 'GET') {
    const { limit, before } = z.strictObject({ limit: seq.pipe(z.int().min(1).max(200)).optional(), before: field.optional() }).parse(queries)
    let messages
    try { messages = repo.listMessages(id, { limit: limit && limit + 1, before }) }
    catch (error) {
      if (error instanceof Error && error.message === 'Invalid session message cursor') throw new HttpError(400, error.message)
      throw error
    }
    const hasMore = limit !== undefined && messages.length > limit
    if (hasMore) messages.shift()
    const state = chats.state(id)
    return json(res, { session, models: state?.models, modes: state?.modes, attachCommand: chats.attachCommand(id),
      queuedPrompts: repo.queue(id), messages, ...(limit && { hasMore }) })
  }
  if (!action && method === 'PATCH') {
    const data = z.strictObject({ title: field.optional(), archived: z.boolean().optional() }).parse(input)
    if (data.archived && chats.isRunning(id)) throw new HttpError(409, 'Stop the session first')
    return json(res, repo.update(id, data))
  }
  if (!action && method === 'DELETE') { await chats.remove(id); return json(res, { ok: true }) }
  if (method !== 'POST' || !action) throw new HttpError(405, 'Unsupported method')
  if (action === 'read') {
    z.strictObject({}).parse(input)
    return json(res, chats.markRead(id))
  }
  if (action === 'queue') {
    const { promptId } = z.strictObject({ promptId: field }).parse(input)
    chats.clearQueue(id, promptId)
    return json(res, { queuedPrompts: repo.queue(id) })
  }
  if (action === 'cancel') {
    const { clearQueue } = z.strictObject({ clearQueue: z.boolean().optional() }).parse(input)
    chats.cancel(id, clearQueue)
    return json(res, { ok: true })
  }
  if (action === 'config') {
    const data = z.strictObject({ modelId: field.optional(), modeId: field.optional() }).refine(value => value.modelId || value.modeId).parse(input)
    if (session.driver !== 'acp' || chats.isRunning(id)) throw new HttpError(409, 'No idle ACP session')
    return json(res, await chats.configure(id, data))
  }
  const mention = (value?: string) => {
    const parsed = /^@(\S+)\s+([\s\S]+)/.exec(value ?? '')
    if (parsed && vault.roles.get(parsed[1]!)?.kind === 'specialist') return { roleId: parsed[1], goalOverride: parsed[2] }
  }
  if (action === 'promote') {
    const data = z.strictObject({ title: field.optional(), playbookId: field.optional(), goalOverride: field.optional() }).parse(input)
    const last = repo.listMessages(id, { limit: 10 }).findLast(item => item.role === 'user')
    return json(res, await chats.promoteSessionToTask(id, { ...data, ...mention(data.goalOverride ?? last?.content_md) }), 202)
  }
  const { text, mode, dispatch } = z.strictObject({ text: field, mode: PromptDeliveryModeSchema.optional(), dispatch: z.boolean().optional() }).parse(input)
  if (session.archived || switching) throw new HttpError(409, 'Session archived or switching')
  const target = mention(text)
  if (dispatch && target) return json(res, await chats.promoteSessionToTask(id, target), 202)
  const result = await chats.submitPrompt(id, text, { mode })
  return json(res, result, 'status' in result ? 202 : 200)
}

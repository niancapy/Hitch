import { constants, closeSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Vault } from '@hitch/core-assets'
import { parse } from 'yaml'
import { z } from 'zod'

const text = z.string().min(1)
export const terminal = z.enum(['completed', 'blocked', 'failed', 'cancelled'])
export const PlaybookStageSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('role'), id: text, role_id: text, prompt_template: text.optional(),
    verify_after: z.boolean().optional(), transitions: z.strictObject({
      ready_for_next: text, needs_human_input: text.optional(), blocked: text.optional(),
    }) }),
  z.strictObject({ kind: z.literal('approval_gate'), id: text, action_summary: text,
    on_approve: text, on_reject: text }),
])
export const PlaybookSchema = z.strictObject({
  id: text.regex(/^[a-zA-Z0-9_-]+$/), name: text, description: text.optional(), initial_stage: text,
  max_stage_transitions: z.int().positive().default(20), stages: PlaybookStageSchema.array().min(1),
}).superRefine((book, ctx) => {
  const ids = new Set(book.stages.map(stage => stage.id))
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (ids.size !== book.stages.length) fail('Duplicate stage id')
  if (!ids.has(book.initial_stage)) fail('Unknown initial stage')
  for (const stage of book.stages) {
    if (terminal.safeParse(stage.id).success) fail('Reserved stage id: ' + stage.id)
    const targets = stage.kind === 'role' ? Object.values(stage.transitions) : [stage.on_approve, stage.on_reject]
    for (const target of targets) if (!ids.has(target) && !terminal.safeParse(target).success) fail('Unknown target: ' + target)
  }
})
export type Playbook = z.infer<typeof PlaybookSchema>
export type Stage = Playbook['stages'][number]

export function validatePlaybook(value: unknown, vault?: Vault) {
  const book = PlaybookSchema.parse(value)
  for (const stage of book.stages) {
    if (vault && stage.kind === 'role' && vault.roles.get(stage.role_id)?.kind !== 'specialist')
      throw new Error('Expected specialist role: ' + stage.role_id)
  }
  return book
}
export function parsePlaybook(value: unknown) {
  return validatePlaybook(typeof value === 'string' ? parse(value) : value)
}
export function loadPlaybooks(dir: string) {
  const root = resolve(dir)
  if (dir.split(/[\\/]/).includes('..') || realpathSync(root) !== root) throw new Error('Unsafe playbook directory')
  const books = new Map<string, Playbook>()
  const directory = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    const bound = '/proc/self/fd/' + directory
    if (realpathSync(bound) !== root) throw new Error('Unsafe playbook directory')
    for (const name of readdirSync(bound).filter(name => name.endsWith('.yaml')).sort()) {
      const fd = openSync(join(bound, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        if (!fstatSync(fd).isFile()) throw new Error('Expected playbook file: ' + name)
        const book = parsePlaybook(readFileSync(fd, 'utf8'))
        if (book.id + '.yaml' !== name) throw new Error('Playbook id mismatch: ' + name)
        books.set(book.id, book)
      } finally { closeSync(fd) }
    }
  } finally { closeSync(directory) }
  return books
}

import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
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
function samePath(left: string, right: string) {
  if (process.platform !== 'win32') return left === right
  const normalize = (value: string) => {
    const unprefixed = value.startsWith('\\\\?\\UNC\\') ? '\\\\' + value.slice(8) : value.startsWith('\\\\?\\') ? value.slice(4) : value
    return resolve(unprefixed).toLowerCase()
  }
  return normalize(left) === normalize(right)
}

function checkPlaybookDirectory(path: string): void {
  const parent = dirname(path)
  if (parent !== path) checkPlaybookDirectory(parent)
  const realPath = realpathSync.native(path)
  const expected = parent === path ? realPath : join(realpathSync.native(parent), basename(path))
  if (!lstatSync(path).isDirectory() || !samePath(realPath, expected)) {
    throw new Error('Unsafe playbook directory')
  }
}

export function loadPlaybooks(dir: string) {
  if (dir.includes('\0') || dir.split(/[\\/]/).includes('..')) throw new Error('Unsafe playbook directory')
  const root = resolve(dir)
  const linux = process.platform === 'linux'
  if (linux) {
    if (realpathSync(root) !== root) throw new Error('Unsafe playbook directory')
  } else {
    checkPlaybookDirectory(root)
  }
  const books = new Map<string, Playbook>()
  const directory = linux ? openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined
  try {
    const bound = directory === undefined ? root : '/proc/self/fd/' + directory
    if (directory !== undefined && realpathSync(bound) !== root) throw new Error('Unsafe playbook directory')
    for (const name of readdirSync(bound).filter(name => name.endsWith('.yaml')).sort()) {
      const file = join(bound, name)
      // Without directory-relative open, recheck the parent and compare the opened file identity.
      if (!linux) checkPlaybookDirectory(root)
      const expected = linux ? undefined : lstatSync(file, { bigint: true })
      const realFile = linux ? undefined : realpathSync.native(file)
      const expectedFile = linux ? undefined : join(realpathSync.native(dirname(file)), name)
      if (expected && (!expected.isFile() || !samePath(realFile!, expectedFile!))) {
        throw new Error('Unsafe playbook file: ' + name)
      }
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const opened = fstatSync(fd, { bigint: true })
        if (!opened.isFile()) throw new Error('Expected playbook file: ' + name)
        if (expected && (opened.dev !== expected.dev || opened.ino !== expected.ino)) throw new Error('Playbook changed: ' + name)
        const book = parsePlaybook(readFileSync(fd, 'utf8'))
        if (book.id + '.yaml' !== name) throw new Error('Playbook id mismatch: ' + name)
        books.set(book.id, book)
      } finally { closeSync(fd) }
    }
  } finally { if (directory !== undefined) closeSync(directory) }
  return books
}

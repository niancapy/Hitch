import { readdirSync, readFileSync, realpathSync } from 'node:fs'
import { parseDocument } from 'yaml'
import { z } from 'zod'
import { AcpRegistrySchema, BuiltinCliPresetSchema, isSecretRef, McpRegistrySchema, RoleSchema, SkillFrontmatterSchema, type Role, type SkillFrontmatter } from '@hitch/shared'
import { vaultPath } from './files.js'

function parseAsset<T>(path: string, source: string, schema: z.ZodType<T>) {
  const doc = parseDocument(source, { prettyErrors: false })
  if (doc.errors.length) throw new Error(path + ': YAML ' + doc.errors[0]!.code)
  let value: unknown
  try {
    value = doc.toJS()
  } catch (error) {
    throw new Error(path + ': YAML ' + (error instanceof Error ? error.message : String(error)))
  }
  const result = schema.safeParse(value)
  if (!result.success) {
    const issue = result.error.issues[0]!
    throw new Error(path + ': ' + issue.path.join('.') + ' ' + (issue.code === 'custom' ? issue.message : issue.code))
  }
  return result.data
}

export function loadVault(vaultDir: string) {
  const root = realpathSync(vaultDir)
  const read = (path: string) => readFileSync(vaultPath(root, path), { encoding: 'utf8' })
  const registry = parseAsset('mcps.yaml', read('mcps.yaml'), McpRegistrySchema)
  const acps = readdirSync(root).includes('acps.yaml') ? parseAsset('acps.yaml', read('acps.yaml'), AcpRegistrySchema)
    : AcpRegistrySchema.parse({ version: '1', providers: {} })
  const roles = new Map<string, Role>()
  const prompts = new Map<string, string>()
  for (const name of readdirSync(vaultPath(root, 'roles')).filter(name => name.endsWith('.yaml')).sort()) {
    const path = 'roles/' + name
    const role = parseAsset(path, read(path), RoleSchema)
    if (name !== role.id + '.yaml') throw new Error(path + ': role id mismatch')
    roles.set(role.id, role)
    try {
      prompts.set(role.prompt.system_file, read(role.prompt.system_file))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  const skills = new Map<string, { meta: SkillFrontmatter; body: string; source: string }>()
  for (const entry of readdirSync(vaultPath(root, 'skills'), { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const path = 'skills/' + entry.name + '/SKILL.md'
    const source = read(path)
    const match = /^---\r?\n([\s\S]*?)^---\r?$(?:\n)?([\s\S]*)/m.exec(source)
    if (!match || match.index !== 0) throw new Error(path + ': malformed frontmatter')
    const meta = parseAsset(path, match[1]!, SkillFrontmatterSchema)
    if (entry.name !== meta.id) throw new Error(path + ': skill id mismatch')
    skills.set(meta.id, { meta, body: match[2]!, source })
  }
  return { registry, roles, prompts, skills, acps }
}

type LoadedVault = ReturnType<typeof loadVault>
export type Vault = Omit<LoadedVault, 'acps'> & Partial<Pick<LoadedVault, 'acps'>>
export interface VaultValidationError { path: string; message: string }

const authHeaders = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'api-key'])

export function headerErrors(vault: Vault, ids: string[]) {
  const errors: VaultValidationError[] = []
  for (const id of ids) {
    const server = vault.registry.servers[id]
    if (!server || !Object.hasOwn(vault.registry.servers, id) || !('headers' in server)) continue
    for (const [key, value] of Object.entries(server.headers ?? {})) {
      if (authHeaders.has(key.toLowerCase()) && !isSecretRef(value.replace(/^[A-Za-z][A-Za-z0-9+.-]* +/, ''))) {
        errors.push({ path: 'mcps.yaml', message: id + ': ' + key + ' requires a secret reference' })
      }
    }
  }
  return errors
}

export function roleErrors(vault: Vault, role: Role) {
  const errors: VaultValidationError[] = []
  const fail = (message: string) => errors.push({ path: 'roles/' + role.id + '.yaml', message })
  if (!vault.prompts.has(role.prompt.system_file)) fail('Missing prompt ' + role.prompt.system_file)
  const acp = role.runtime.driver === 'acp'
  if (acp && !role.runtime.cli_preset) fail('ACP requires cli_preset')
  const preset = role.runtime.cli_preset
  if (acp && preset && !BuiltinCliPresetSchema.safeParse(preset).success && !Object.hasOwn(vault.acps?.providers ?? {}, preset)) fail('Unknown ACP preset ' + preset)
  const scope = role.kind === 'main' ? 'main' : 'squad'
  const mounted = new Set<string>()
  for (const { id } of role.mcps) {
    if (mounted.has(id)) fail('Duplicate MCP ' + id)
    mounted.add(id)
    const server = Object.hasOwn(vault.registry.servers, id) && vault.registry.servers[id]
    if (!server) fail('Missing MCP ' + id)
    else {
      if (!server.scope.includes(scope)) fail(id + ': missing scope ' + scope)
      if (acp && !server.acp_passthrough) fail(id + ': requires acp_passthrough')
      if ('builtin' in server && id !== '_hitch_blackboard') fail('Unknown builtin ' + id)
    }
  }
  for (const id of role.skills) {
    const skill = vault.skills.get(id)
    if (!skill) fail('Missing skill ' + id)
    else for (const required of skill.meta.requires.mcps) {
      if (!mounted.has(required)) fail(id + ': requires MCP ' + required)
    }
  }
  return errors
}

export function validateVault(vault: Vault) {
  const errors = Array.from(vault.roles.values()).flatMap(role => roleErrors(vault, role))
  errors.push(...headerErrors(vault, Object.keys(vault.registry.servers)))
  return { ok: errors.length === 0, errors }
}

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { computeConfigHash, type McpServer, type Role } from '@hitch/shared'
import { atomicWrite, checkRelative } from './files.js'
import { createEnvSecretProvider, resolveSecretString, type SecretProvider } from './secrets.js'
import { headerErrors, roleErrors, type Vault } from './vault-loader.js'

type Preset = NonNullable<Role['runtime']['cli_preset']>
type Filter = McpServer['tool_filter']
type Server = Exclude<McpServer, { builtin: true }>
interface CompileOptions {
  roleId: string
  cliPresetOverride?: Preset
  repoRulesMd?: string
  builtinBlackboard?: { url: string; token: string }
  secretProvider?: SecretProvider
  resolveSecrets?: boolean
}

function mergeFilters(server: Filter, role: Filter) {
  const deny = [...new Set([...(server?.deny ?? []), ...(role?.deny ?? [])])].sort()
  const allow = server?.allow && role?.allow
    ? role.allow.filter(tool => server.allow!.includes(tool))
    : server?.allow ?? role?.allow
  return allow ? { deny, allow: [...new Set(allow.filter(tool => !deny.includes(tool)))].sort() } : { deny }
}

const skillRoots: Record<string, string> = { 'claude-code': '.claude', codex: '.agents', antigravity: '.agents', 'gemini-cli': '.gemini', dsh: '.hitch' }

export function compileRole(vault: Vault, options: CompileOptions) {
  const base = vault.roles.get(options.roleId)
  if (!base) throw new Error('Unknown role ' + options.roleId)
  const errors = [...roleErrors(vault, base), ...headerErrors(vault, base.mcps.map(binding => binding.id))]
  if (errors.length) throw new Error(errors.map(error => error.path + ': ' + error.message).join('; '))
  const role = options.cliPresetOverride
    ? { ...base, runtime: { ...base.runtime, cli_preset: options.cliPresetOverride } }
    : base
  const preset = role.runtime.cli_preset
  const custom = preset && vault.acps && Object.hasOwn(vault.acps.providers, preset) ? vault.acps.providers[preset] : undefined
  const sections = [vault.prompts.get(role.prompt.system_file)!]
  if (role.prompt.inherit_repo_rules && options.repoRulesMd) sections.push(options.repoRulesMd)
  const workspaceFiles: { relativePath: string; content: string }[] = []
  const targetOwners = new Map<string, string>()
  const skills = role.skills.map(id => {
    const { meta, source, body } = vault.skills.get(id)!
    if (meta.injection_mode === 'inline_system') sections.push(body)
    if (meta.injection_mode === 'workspace_file') {
      if (!preset) throw new Error(id + ': workspace_file requires cli_preset')
      const directory = custom ? custom.skills_dir ?? '.hitch/skills' : `${skillRoots[preset]}/skills`
      const path = meta.driver_overrides?.[preset]?.target_path ?? [directory, id, 'SKILL.md'].join('/')
      const relativePath = checkRelative(path)
      const owner = targetOwners.get(relativePath)
      if (owner !== undefined) throw new Error(relativePath + ': conflicting skills ' + owner + ' and ' + id)
      targetOwners.set(relativePath, id)
      workspaceFiles.push({ relativePath, content: source })
    }
    return meta
  })

  const mcpServers: Record<string, Server> = Object.create(null)
  const runtimeServers: Record<string, Server> = Object.create(null)
  const warnings: string[] = []
  const provider = options.secretProvider ?? createEnvSecretProvider()
  for (const binding of role.mcps) {
    const { id } = binding
    const spec = vault.registry.servers[id]!
    const tool_filter = mergeFilters(spec.tool_filter, binding.tool_filter_override)
    const preview: Server = 'builtin' in spec
      ? { transport: spec.transport, scope: spec.scope, acp_passthrough: spec.acp_passthrough, tool_filter,
          url: 'secret://blackboard_url', headers: { Authorization: 'Bearer secret://blackboard_token' } }
      : { ...spec, tool_filter }
    mcpServers[id] = preview
    if (!options.resolveSecrets) continue
    const missing: string[] = []
    function resolveFields(fields: Record<string, string>) {
      return Object.fromEntries(Object.entries(fields).map(([key, value]) => {
        const result = resolveSecretString(value, provider)
        missing.push(...result.missing)
        return [key, result.resolved]
      }))
    }
    let resolved = preview
    if ('builtin' in spec) {
      const blackboard = options.builtinBlackboard
      if (!blackboard?.url || !blackboard.token) missing.push('builtinBlackboard')
      else resolved = { ...preview, transport: 'streamable_http', url: blackboard.url, headers: { Authorization: 'Bearer ' + blackboard.token } }
    } else if (preview.transport === 'stdio' && preview.env) {
      resolved = { ...preview, env: resolveFields(preview.env) }
    } else if (preview.transport === 'streamable_http' && preview.headers) {
      resolved = { ...preview, headers: resolveFields(preview.headers) }
    }
    if (!missing.length) runtimeServers[id] = resolved
    else {
      const reason = id + ': missing ' + missing.join(', ')
      if (binding.required !== false) throw new Error(reason)
      warnings.push(reason)
    }
  }
  const resolvedEnv: Record<string, string> = Object.create(null)
  const env = Object.fromEntries(Object.entries(custom?.env ?? {}).map(([name, value]) => {
    if (options.resolveSecrets) {
      const result = resolveSecretString(value, provider)
      if (result.missing.length) throw new Error(`${preset}: missing ${result.missing.join(', ')}`)
      resolvedEnv[name] = result.resolved
    }
    return [name, /^secret:\/\/[\w-]+$/.test(value) ? value : computeConfigHash(value)]
  }))
  const snapshot = { role, systemPrompt: sections.join('\n\n'), skills, workspaceFiles, mcpServers,
    ...(custom && { acpProvider: { ...custom, env } }) }
  return { snapshot, compiledConfigHash: computeConfigHash(snapshot), warnings,
    ...(options.resolveSecrets && { runtime: { mcpServers: runtimeServers, resolvedEnv } }) }
}

export function writeConfigSnapshot(snapshotsDir: string, compiled: ReturnType<typeof compileRole>) {
  const { compiledConfigHash, snapshot } = compiled
  if (computeConfigHash(snapshot) !== compiledConfigHash) throw new Error('Snapshot hash mismatch')
  mkdirSync(snapshotsDir, { recursive: true })
  const path = join(snapshotsDir, compiledConfigHash + '.json')
  atomicWrite(path, JSON.stringify({ ...snapshot, compiledConfigHash }, null, 2))
  return path
}

import { cpSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { McpServerSchema } from '@hitch/shared'
import { compileRole, createMapSecretProvider, loadVault, materializeWorkspaceFiles, writeConfigSnapshot } from '../src/index.js'
import { tempDir, vaultDir } from './fixture.js'

it('compiles custom ACP secrets only into the runtime and hashes the provider', () => {
  const root = tempDir()
  for (const part of ['mcps.yaml', 'prompts', 'roles', 'skills']) cpSync(join(vaultDir, part), join(root, part), { recursive: true })
  expect(loadVault(root).acps.providers).toEqual({})
  writeFileSync(join(root, 'acps.yaml'), `version: '1'\nproviders:\n  kimi-cli: {label: Kimi, command: kimi, skills_dir: .kimi/skills, env: {KEY: 'secret://kimi_key'}}`)
  const vault = loadVault(root)
  const options = { roleId: 'coder', cliPresetOverride: 'kimi-cli', resolveSecrets: true,
    builtinBlackboard: { url: 'http://localhost', token: 'fixture' }, secretProvider: createMapSecretProvider({ kimi_key: 'fixture-value' }) }
  const result = compileRole(vault, options)
  expect(result.runtime?.resolvedEnv.KEY).toBe('fixture-value')
  expect(result.snapshot.workspaceFiles[0]?.relativePath).toContain('.kimi/skills/')
  expect(readFileSync(writeConfigSnapshot(join(root, 'snapshots'), result), 'utf8')).not.toContain('fixture-value')
  vault.acps.providers['kimi-cli']!.args.push('acp')
  expect(compileRole(vault, options).compiledConfigHash).not.toBe(result.compiledConfigHash)
})

it('selects the preset path and hashes the effective configuration', () => {
  const vault = loadVault(vaultDir)
  const hashes = new Set<string>()
  const roots = { 'claude-code': '.claude', codex: '.agents', 'gemini-cli': '.gemini', dsh: '.hitch' } as const
  for (const preset of Object.keys(roots) as (keyof typeof roots)[]) {
    const options = { roleId: 'coder', cliPresetOverride: preset }
    const compiled = compileRole(vault, options)
    const [file] = compiled.snapshot.workspaceFiles
    expect(file!.relativePath).toBe(roots[preset] + '/skills/tdd-self-dev/SKILL.md')
    expect(compileRole(vault, options).compiledConfigHash).toBe(compiled.compiledConfigHash)
    hashes.add(compiled.compiledConfigHash)
    const worktree = tempDir()
    materializeWorkspaceFiles(worktree, [file!])
    expect(readFileSync(join(worktree, file!.relativePath), 'utf8')).toBe(vault.skills.get('tdd-self-dev')!.source)
  }
  expect(hashes.size).toBe(4)
})

it('compiles inline and on-demand skills and honors driver overrides', () => {
  const vault = loadVault(vaultDir)
  const skill = vault.skills.get('tdd-self-dev')!
  const options = { roleId: 'coder', repoRulesMd: 'fixture repo rules' }
  skill.meta.driver_overrides = { 'claude-code': { target_path: 'custom/skill.md' } }
  expect(compileRole(vault, options).snapshot.workspaceFiles[0]!.relativePath).toBe('custom/skill.md')
  skill.meta.injection_mode = 'inline_system'
  const inline = compileRole(vault, options).snapshot
  expect(inline.systemPrompt).toContain(skill.body)
  expect(inline.systemPrompt).toContain(options.repoRulesMd)
  skill.meta.injection_mode = 'on_demand'
  const index = compileRole(vault, options).snapshot
  expect(index.skills).toContainEqual(skill.meta)
  expect(index.workspaceFiles).toEqual([])
  expect(index.systemPrompt).not.toContain(skill.body)
  expect(compileRole(vault, { ...options, roleId: 'main' }).snapshot.systemPrompt).not.toContain(options.repoRulesMd)
})

it('intersects allow lists, including an empty intersection, and preserves every deny', () => {
  const vault = loadVault(vaultDir)
  const role = vault.roles.get('coder')!.mcps.find(binding => binding.id === 'github')!
  role.tool_filter_override = { allow: ['get_issue', 'create_pull_request', 'other', 'delete_repository'], deny: ['create_pull_request'] }
  const filter = () => compileRole(vault, { roleId: 'coder' }).snapshot.mcpServers.github!.tool_filter
  expect(filter()).toEqual({ allow: ['get_issue'], deny: ['create_pull_request', 'delete_repository', 'merge_pull_request'] })
  role.tool_filter_override.allow = ['other']
  expect(filter()!.allow).toEqual([])
})

it('isolates runtime credentials from the hash, preview and persisted snapshot', () => {
  const vault = loadVault(vaultDir)
  const preview = compileRole(vault, { roleId: 'coder' })
  const options = { roleId: 'coder', resolveSecrets: true, builtinBlackboard: { url: 'http://localhost/test', token: 'fixture-board' },
    secretProvider: createMapSecretProvider({ github_pat: 'fixture-github' }) }
  const compiled = compileRole(vault, options)
  expect(preview.runtime).toBeUndefined()
  expect(compiled.compiledConfigHash).toBe(preview.compiledConfigHash)
  expect(compiled.runtime!.mcpServers.github).toMatchObject({ env: { GITHUB_PERSONAL_ACCESS_TOKEN: 'fixture-github' } })
  expect(compiled.runtime!.mcpServers._hitch_blackboard).toMatchObject({ url: options.builtinBlackboard.url, headers: { Authorization: 'Bearer fixture-board' } })
  expect(McpServerSchema.safeParse(compiled.runtime!.mcpServers._hitch_blackboard).success).toBe(true)
  const dir = join(tempDir(), 'snapshots')
  const path = writeConfigSnapshot(dir, compiled)
  expect(path).toBe(join(dir, preview.compiledConfigHash + '.json'))
  const content = readFileSync(path, 'utf8')
  expect(JSON.parse(content)).toEqual({ ...preview.snapshot, compiledConfigHash: preview.compiledConfigHash })
  expect(content).toContain('secret://github_pat')
  for (const value of ['fixture-board', 'fixture-github', options.builtinBlackboard.url]) expect(content).not.toContain(value)
})

it('skips optional missing credentials and fails required bindings', () => {
  const vault = loadVault(vaultDir)
  const options = { roleId: 'coder', resolveSecrets: true, secretProvider: createMapSecretProvider({}) }
  expect(() => compileRole(vault, options)).toThrow('builtinBlackboard')
  const configured = { ...options, builtinBlackboard: { url: 'http://localhost/test', token: 'fixture' } }
  const compiled = compileRole(vault, configured)
  expect(compiled.warnings).toEqual(['github: missing github_pat'])
  expect(Object.keys(compiled.runtime!.mcpServers)).toEqual(['_hitch_blackboard'])
  vault.roles.get('coder')!.mcps.find(binding => binding.id === 'github')!.required = true
  expect(() => compileRole(vault, configured)).toThrow('github: missing github_pat')
  const main = compileRole(vault, { ...options, roleId: 'main', secretProvider: createMapSecretProvider({ personal_notes_mcp_token: 'fixture-notes' }) })
  expect(main.runtime!.mcpServers['personal-notes']).toMatchObject({ headers: { Authorization: 'Bearer fixture-notes' } })
})

it.each(['../outside', '/absolute', 'a//b', 'linked/file', 'link-file'])('rejects workspace target %s', relativePath => {
  const root = tempDir()
  const worktree = join(root, 'worktree')
  mkdirSync(worktree)
  symlinkSync(root, join(worktree, 'linked'))
  symlinkSync(join(root, 'outside'), join(worktree, 'link-file'))
  expect(() => materializeWorkspaceFiles(worktree, [{ relativePath, content: 'fixture' }])).toThrow()
  expect(existsSync(join(root, 'outside'))).toBe(false)
  expect(existsSync(join(root, 'file'))).toBe(false)
})

it('reports both skills that target the same workspace file', () => {
  const vault = loadVault(vaultDir)
  vault.roles.get('coder')!.skills.push('code-review-strict')
  const target = '.claude/skills/tdd-self-dev/SKILL.md'
  vault.skills.get('code-review-strict')!.meta.driver_overrides = { 'claude-code': { target_path: target } }
  const compile = () => compileRole(vault, { roleId: 'coder' })
  expect(compile).toThrow(target)
  expect(compile).toThrow(/tdd-self-dev and code-review-strict/)
})

it('requires an ACP role preset even when the caller selects another preset', () => {
  const vault = loadVault(vaultDir)
  delete vault.roles.get('coder')!.runtime.cli_preset
  expect(() => compileRole(vault, { roleId: 'coder', cliPresetOverride: 'codex' })).toThrow('ACP requires cli_preset')
})

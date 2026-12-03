import { cpSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { compileRole, loadVault, validateVault } from '../src/index.js'
import { tempDir, vaultDir } from './fixture.js'

it('loads the real vault and validates every configured role', () => {
  const vault = loadVault(vaultDir)
  expect([...vault.roles.keys()]).toEqual(['coder', 'main', 'reviewer'])
  expect([...vault.skills.keys()].sort()).toEqual(['code-review-strict', 'tdd-self-dev'])
  expect(validateVault(vault)).toEqual({ ok: true, errors: [] })
})

it.each([
  ['mcps.yaml', '[', 'YAML'],
  ['roles/main.yaml', 'name: *missing_name', 'Unresolved alias'],
  ['roles/coder.yaml', '{}', 'invalid'],
  ['skills/tdd-self-dev/SKILL.md', 'missing delimiters', 'frontmatter'],
  ['roles/coder.yaml', 'rename', 'id mismatch'],
  ['skills/tdd-self-dev/SKILL.md', 'rename', 'id mismatch'],
])('reports the asset path and cause for %s', (path, input, reason) => {
  const root = tempDir()
  cpSync(vaultDir, root, { recursive: true })
  const file = join(root, path)
  writeFileSync(file, input === 'rename' ? readFileSync(file, 'utf8').replace(/^id: .+$/m, 'id: other') : input)
  expect(() => loadVault(root)).toThrow(path + ':')
  expect(() => loadVault(root)).toThrow(reason)
})

it.each(['../outside.md', 'prompts/link.md'])('rejects prompt outside the vault via %s', path => {
  const root = tempDir()
  const vault = join(root, 'vault')
  cpSync(vaultDir, vault, { recursive: true })
  writeFileSync(join(root, 'outside.md'), 'fixture')
  symlinkSync(join(root, 'outside.md'), join(vault, 'prompts/link.md'))
  const file = join(vault, 'roles/coder.yaml')
  writeFileSync(file, readFileSync(file, 'utf8').replace('prompts/coder.md', path))
  expect(() => loadVault(vault)).toThrow(path)
})

it.each(['scope squad', 'scope main', 'acp_passthrough', 'requires MCP', 'cli_preset', 'Missing prompt', 'Missing MCP', 'Missing skill'])('enforces %s at check and compile', reason => {
  const vault = loadVault(vaultDir)
  const role = vault.roles.get(reason === 'scope main' ? 'main' : 'coder')!
  switch (reason) {
    case 'scope squad': role.mcps.push({ id: 'personal-notes' }); break
    case 'scope main': role.mcps.push({ id: '_hitch_blackboard' }); break
    case 'acp_passthrough': vault.registry.servers.github!.acp_passthrough = false; break
    case 'requires MCP': role.mcps.shift(); break
    case 'cli_preset': delete role.runtime.cli_preset; break
    case 'Missing prompt': vault.prompts.delete(role.prompt.system_file); break
    case 'Missing MCP': role.mcps.push({ id: 'absent' }); break
    case 'Missing skill': role.skills.push('absent'); break
  }
  expect(validateVault(vault).errors).toContainEqual({ path: 'roles/' + role.id + '.yaml', message: expect.stringContaining(reason) })
  expect(() => compileRole(vault, { roleId: role.id })).toThrow(reason)
})

it.each(['Authorization', 'PROXY-AUTHORIZATION', 'x-Api-Key', 'api-key'])('requires a secret reference for %s', key => {
  const vault = loadVault(vaultDir)
  const server = vault.registry.servers['personal-notes']!
  if (!('headers' in server)) throw new Error('Expected HTTP fixture')
  server.headers = { [key]: 'Bearer fixture-literal' }
  const message = 'personal-notes: ' + key + ' requires a secret reference'
  expect(validateVault(vault)).toEqual({ ok: false, errors: [{ path: 'mcps.yaml', message }] })
  expect(() => compileRole(vault, { roleId: 'main' })).toThrow(new Error('mcps.yaml: ' + message))
  vault.roles.get('main')!.mcps = []
  expect(validateVault(vault).ok).toBe(false)
})

it.each(['secret://notes', 'Bearer secret://notes', 'Basic secret://notes'])('preserves allowed headers with %s', value => {
  const vault = loadVault(vaultDir)
  const server = vault.registry.servers['personal-notes']!
  if (!('headers' in server)) throw new Error('Expected HTTP fixture')
  server.headers = { Authorization: value, Accept: 'application/json' }
  expect(validateVault(vault).ok).toBe(true)
  expect(compileRole(vault, { roleId: 'main' }).snapshot.mcpServers['personal-notes']).toMatchObject({ headers: server.headers })
})

it.each(['antigravity', 'codex'] as const)('loads and compiles an ACP main role for %s', preset => {
  const root = tempDir()
  cpSync(vaultDir, root, { recursive: true })
  const main = loadVault(root).roles.get('main')!
  main.runtime = { ...main.runtime, driver: 'acp', cli_preset: preset }
  main.prompt.inherit_repo_rules = true
  main.mcps = [{ id: '_hitch_blackboard' }]
  main.skills = ['tdd-self-dev', 'code-review-strict']
  writeFileSync(join(root, 'roles/main.yaml'), JSON.stringify(main))
  const vault = loadVault(root)
  const board = vault.registry.servers._hitch_blackboard!
  const compile = () => compileRole(vault, { roleId: 'main', repoRulesMd: 'fixture rules' }).snapshot
  expect(() => compile()).toThrow('missing scope main')
  board.scope.push('main')
  board.acp_passthrough = false
  expect(() => compile()).toThrow('requires acp_passthrough')
  board.acp_passthrough = true
  for (const id of main.skills) {
    const overrides = vault.skills.get(id)!.meta.driver_overrides!
    expect(overrides[preset]?.target_path).toBe(`.agents/skills/${id}/SKILL.md`)
    delete overrides[preset] // Exercise the default discovery root as well.
  }
  expect(validateVault(vault)).toEqual({ ok: true, errors: [] })
  const snapshot = compile()
  expect(snapshot.systemPrompt).toBe(vault.prompts.get(main.prompt.system_file) + '\n\nfixture rules')
  expect(snapshot.workspaceFiles.map(file => file.relativePath)).toEqual(main.skills.map(id => `.agents/skills/${id}/SKILL.md`))
  expect(snapshot.mcpServers._hitch_blackboard).toMatchObject({ acp_passthrough: true, scope: expect.arrayContaining(['main']) })
  delete vault.roles.get('main')!.runtime.cli_preset
  expect(validateVault(vault).ok).toBe(false)
  expect(() => compile()).toThrow('ACP requires cli_preset')
})

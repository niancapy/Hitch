import { expect, it } from 'vitest'
import { AcpRegistrySchema, McpRegistrySchema, McpServerSchema, RoleSchema, SkillFrontmatterSchema } from '../src/index.js'

it('only registers controlled, non-builtin ACP identifiers and commands', () => {
  const registry = (id: string, command: string) => AcpRegistrySchema.safeParse({ version: '1', providers: { [id]: { command, label: id } } })
  expect(registry('kimi-cli', 'kimi').success).toBe(true)
  for (const id of ['codex', 'BAD', '../bin', 'a'.repeat(65)]) expect(registry(id, 'kimi').success).toBe(false)
  for (const command of ['', 'x -p', '../bin', 'x\\..\\bin']) expect(registry('kimi', command).success).toBe(false)
})

it('preserves transport-specific fields across a vault registry', () => {
  const common = { scope: ['squad'], acp_passthrough: true }
  const servers = {
    github: { ...common, transport: 'stdio', command: 'npx', env: { TOKEN: 'secret://github_pat' } },
    _hitch_blackboard: { ...common, transport: 'streamable_http', builtin: true },
    notes: { ...common, transport: 'streamable_http', url: 'http://localhost/mcp',
      headers: { Authorization: 'Bearer secret://notes' } },
  }
  const registry = { version: '1', servers }
  expect(McpRegistrySchema.parse(registry)).toEqual(registry)
  expect(McpRegistrySchema.safeParse({ ...registry, version: 1 }).success).toBe(false)
  expect(McpServerSchema.safeParse({ ...common, transport: 'stdio' }).success).toBe(false)
  expect(McpServerSchema.safeParse({ ...common, transport: 'streamable_http' }).success).toBe(false)
  expect(McpServerSchema.safeParse({ ...servers.github, url: servers.notes.url }).success).toBe(false)
})

it('validates skill frontmatter including nested driver overrides', () => {
  const skill = {
    id: 'review', name: 'Review', version: '1.0.0', description: 'Inspect changes', tags: ['review'],
    requires: { mcps: ['_hitch_blackboard'], bins: ['git'], env: [] }, injection_mode: 'workspace_file',
    driver_overrides: { codex: { target_path: '.agents/skills/review/SKILL.md' } },
  }
  expect(SkillFrontmatterSchema.parse(skill)).toEqual(skill)
  expect(SkillFrontmatterSchema.safeParse({ ...skill, injection_mode: 'file' }).success).toBe(false)
  expect(SkillFrontmatterSchema.safeParse({ ...skill, requires: { ...skill.requires, bin: [] } }).success).toBe(false)
})

it('validates role runtime, MCP filters, workspace and permissions', () => {
  const role = {
    id: 'coder', name: 'Coder', kind: 'specialist', description: 'Implement tasks',
    runtime: { driver: 'acp', cli_preset: 'codex', model_profile: 'coding',
      node_selector: { preferred_tags: [], fallback_any: true } },
    prompt: { system_file: 'prompts/coder.md', inherit_repo_rules: true },
    skills: [], mcps: [{ id: 'github', tool_filter_override: { allow: ['get_issue'] } }],
    workspace: { isolation: 'git_worktree', auto_cleanup_on_pass: false },
    permissions: { sandbox_mode: 'workspace_write', auto_approve: [], require_approval: ['shell:*'],
      limits: { max_turns: 20, timeout_sec: 600, max_cost_usd: 1 } },
  }
  expect(RoleSchema.parse(role)).toEqual(role)
  expect(RoleSchema.safeParse({ ...role, runtime: { ...role.runtime, driver: 'shell' } }).success).toBe(false)
  expect(RoleSchema.safeParse({ ...role, workspace: { ...role.workspace, extra: true } }).success).toBe(false)
})

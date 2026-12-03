import { z } from 'zod'

const text = z.string().min(1)
const list = z.array(text)
export const CliPresetSchema = z.enum(['claude-code', 'codex', 'gemini-cli', 'dsh', 'antigravity'])
export type CliPreset = z.infer<typeof CliPresetSchema>
const toolFilter = z.strictObject({ allow: list.optional(), deny: list.optional() })

export const SkillFrontmatterSchema = z.strictObject({
  id: text,
  version: text,
  name: text,
  description: text,
  tags: list,
  requires: z.strictObject({ mcps: list, bins: list, env: list }),
  injection_mode: z.enum(['inline_system', 'workspace_file', 'on_demand']),
  driver_overrides: z.partialRecord(CliPresetSchema, z.strictObject({ target_path: text })).optional(),
})

const serverFields = {
  scope: z.array(z.enum(['main', 'squad'])),
  acp_passthrough: z.boolean(),
  tool_filter: toolFilter.optional(),
}

export const McpServerSchema = z.union([
  z.strictObject({
    ...serverFields,
    transport: z.literal('stdio'),
    command: text,
    args: z.array(z.string()).optional(),
    env: z.record(text, z.string()).optional(),
  }),
  z.strictObject({
    ...serverFields,
    transport: z.literal('streamable_http'),
    url: z.url({ protocol: /^https?$/ }),
    headers: z.record(text, z.string()).optional(),
  }),
  z.strictObject({
    ...serverFields,
    transport: z.literal('streamable_http'),
    builtin: z.literal(true),
  }),
])

export const McpRegistrySchema = z.strictObject({
  version: z.literal('1'),
  servers: z.record(text, McpServerSchema),
})

export const RoleSchema = z.strictObject({
  id: text,
  name: text,
  kind: z.enum(['main', 'specialist']),
  description: text,
  runtime: z.strictObject({
    driver: z.enum(['pi', 'acp', 'pty_fallback']),
    cli_preset: CliPresetSchema.optional(),
    model_profile: text,
    node_selector: z.strictObject({ preferred_tags: list, fallback_any: z.boolean() }),
  }),
  prompt: z.strictObject({ system_file: text, inherit_repo_rules: z.boolean() }),
  skills: list,
  mcps: z.array(z.strictObject({
    id: text,
    required: z.boolean().optional(),
    tool_filter_override: toolFilter.optional(),
  })),
  workspace: z.strictObject({
    isolation: z.enum(['git_worktree', 'shared', 'readonly', 'ephemeral_tmp']),
    auto_cleanup_on_pass: z.boolean(),
  }),
  permissions: z.strictObject({
    sandbox_mode: z.enum(['read_only', 'workspace_write']),
    auto_approve: list,
    require_approval: list,
    limits: z.strictObject({
      max_turns: z.int().positive(),
      timeout_sec: z.int().positive(),
      max_cost_usd: z.number().nonnegative(),
    }),
  }),
})

export type SkillFrontmatter = z.infer<typeof SkillFrontmatterSchema>
export type McpServer = z.infer<typeof McpServerSchema>
export type McpRegistry = z.infer<typeof McpRegistrySchema>
export type Role = z.infer<typeof RoleSchema>

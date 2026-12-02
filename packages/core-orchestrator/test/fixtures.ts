import type { Vault } from '@hitch/core-assets'
import type { Role } from '@hitch/shared'
import { parsePlaybook } from '../src/playbook.js'

export const book = parsePlaybook({ id: 'dev', name: 'Development', initial_stage: 'plan', stages: [
  { kind: 'role', id: 'plan', role_id: 'planner', transitions: { ready_for_next: 'gate' } },
  { kind: 'approval_gate', id: 'gate', action_summary: 'Review plan', on_reject: 'plan', on_approve: 'code' },
  { kind: 'role', id: 'code', role_id: 'coder', verify_after: true, transitions: { ready_for_next: 'review' } },
  { kind: 'role', id: 'review', role_id: 'reviewer', transitions: { ready_for_next: 'completed' } },
] })
export function vaultFixture(): Vault {
  const roles = new Map<string, Role>()
  for (const id of ['planner','coder','reviewer']) roles.set(id, {
    id, kind: 'specialist', name: id, description: id, runtime: { driver: 'acp', cli_preset: 'codex', model_profile: 'mock',
      node_selector: { preferred_tags: [], fallback_any: true } },
    workspace: { isolation: id === 'reviewer' ? 'readonly' : 'git_worktree', auto_cleanup_on_pass: false },
    prompt: { system_file: 'rules', inherit_repo_rules: true }, mcps: [{ id: '_hitch_blackboard' }],
    skills: id === 'reviewer' ? ['review'] : [], permissions: { sandbox_mode: id === 'reviewer' ? 'read_only' : 'workspace_write',
      auto_approve: ['read_file:*'], require_approval: ['shell:*'], limits: { timeout_sec: 10, max_cost_usd: 1, max_turns: 2 } },
  })
  return { roles, prompts: new Map([['rules', 'Follow task instructions']]), registry: { version: '1', servers: {
    _hitch_blackboard: { builtin: true, transport: 'streamable_http', scope: ['squad'], acp_passthrough: true },
  } }, skills: new Map([['review', { body: 'review carefully', source: 'review skill', meta: {
    id: 'review', name: 'review', version: '1', tags: [], description: 'review', injection_mode: 'workspace_file',
    requires: { env: [], bins: [], mcps: [] },
  } }]]) }
}

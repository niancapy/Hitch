import { expect, it } from 'vitest'
import { evaluatePermission, selectPermissionOption } from '../src/permissions.js'

const coder = { sandbox_mode: 'workspace_write' as const, auto_approve: ['write_file:packages/**', 'read_file:*', 'shell:pnpm verify*', 'mcp:_hitch_blackboard:*'],
  require_approval: ['write_file:packages/seed/**', 'shell:git push*'], limits: { max_turns: 45, timeout_sec: 1200, max_cost_usd: 4 } }
it.each([
  ['write_file:packages/seed/src/file', 'require_approval', 'write_file:packages/seed/**'],
  ['write_file:packages/core-drivers/src/file', 'auto_approve', 'write_file:packages/**'],
  ['read_file:a/b', 'auto_approve', 'read_file:*'], ['shell:git push origin main', 'require_approval', 'shell:git push*'],
  ['shell:pnpm verify', 'auto_approve', 'shell:pnpm verify*'],
  ['mcp:_hitch_blackboard:get', 'auto_approve', 'mcp:_hitch_blackboard:*'],
])('evaluates %s', (action, decision, rule) => expect(evaluatePermission(coder, action)).toEqual({ decision, rule }))

it('requires approval for read-only writes and unmatched literal patterns', () => {
  const reviewer = { ...coder, sandbox_mode: 'read_only' as const, auto_approve: ['*'] }
  for (const verb of ['write_file', 'edit_file', 'delete_file', 'apply_patch']) {
    expect(evaluatePermission(reviewer, verb + ':path')).toEqual({ decision: 'require_approval', reason: 'read_only' })
  }
  const policy = { ...coder, auto_approve: ['read_file:a.[x]+*'] }
  expect(evaluatePermission(policy, 'read_file:a.[x]+b').decision).toBe('auto_approve')
  expect(evaluatePermission(policy, 'read_file:aZxxx').decision).toBe('require_approval')
  const request = { options: [{ kind: 'allow_once', optionId: 'yes' }, { kind: 'reject_once', optionId: 'no' }] }
  expect(selectPermissionOption(evaluatePermission(coder, 'read_file:a'), request)).toBe('yes')
  expect(selectPermissionOption(evaluatePermission(coder, 'unknown'), request)).toBe('no')
  expect(selectPermissionOption(evaluatePermission(coder, 'unknown'), { options: [] })).toBeNull()
})

it.each(['../outside', '/absolute', 'packages/../elsewhere'])('requires approval for noncanonical path %s', path => {
  expect(evaluatePermission(coder, 'read_file:' + path)).toEqual({ decision: 'require_approval', reason: 'invalid_path' })
})

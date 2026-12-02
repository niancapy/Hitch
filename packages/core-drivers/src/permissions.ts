import type { Role } from '@hitch/shared'

// Actions are opaque strings. Both wildcard spellings span path separators.
function matches(rule: string, action: string) {
  const parts = rule.split(/\*+/)
  const prefix = parts.shift()!
  if (!parts.length) return action === prefix
  const suffix = parts.pop()!
  if (!action.startsWith(prefix) || !action.endsWith(suffix)) return false
  let offset = prefix.length
  for (const part of parts) {
    const found = action.indexOf(part, offset)
    if (found < 0) return false
    offset = found + part.length
  }
  return offset <= action.length - suffix.length
}

export function evaluatePermission(policy: Role['permissions'], action: string) {
  const required = policy.require_approval.find(rule => matches(rule, action))
  if (required) return { decision: 'require_approval', rule: required } as const
  if (policy.sandbox_mode === 'read_only' && /^(write_file|edit_file|delete_file|apply_patch):/.test(action)) {
    return { decision: 'require_approval', reason: 'read_only' } as const
  }
  if (/^(read_file|write_file|edit_file|delete_file|apply_patch):/.test(action)) {
    const path = action.slice(action.indexOf(':') + 1)
    if (/[\\\x00-\x1f]/.test(path) || /^[A-Za-z]:/.test(path) ||
        path.split('/').some(part => !part || part === '.' || part === '..')) {
      return { decision: 'require_approval', reason: 'invalid_path' } as const
    }
  }
  const allowed = policy.auto_approve.find(rule => matches(rule, action))
  if (allowed) return { decision: 'auto_approve', rule: allowed } as const
  return { decision: 'require_approval', reason: 'unmatched' } as const
}

export function selectPermissionOption(result: ReturnType<typeof evaluatePermission>,
  request: { options: { optionId: string, kind: string }[] }) {
  const kind = result.decision === 'auto_approve' ? 'allow_once' : 'reject_once'
  return request.options.find(option => option.kind === kind)?.optionId ?? null
}

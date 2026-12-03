export const taskLabels = {
  running: '执行中',
  awaiting_approval: '待审批',
  queued: '排队中',
  blocked: '已阻塞',
  completed: '已完成',
  failed: '失败',
  cancelled: '已取消',
}
const labels: Record<string, string> = {
  ...taskLabels,
  starting: '启动中',
  paused: '已暂停',
  succeeded: '成功',
  aborted: '已中止',
  pending: '待审批',
  approved: '已批准',
  rejected: '已驳回',
  expired: '已过期',
  acp_permission: '工具权限',
  playbook_gate: '阶段门控',
  main_agent_tool: '主 Agent 工具',
  online: '在线',
  offline: '离线',
}
export const label = (status: string) => labels[status] ?? status

export function pretty(raw: string) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw
  }
}

export function diffLines(raw: string) {
  let oldLine = 0,
    newLine = 0,
    inHunk = false
  return raw.split(/\r?\n/).map((text) => {
    let kind = 'context',
      before: number | undefined,
      after: number | undefined
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      inHunk = true
      kind = 'hunk'
    } else if (/^(diff --git|--- |\+\+\+ )/.test(text)) {
      inHunk = false
      kind = 'file'
    } else if (inHunk && text.startsWith('+')) {
      kind = 'add'
      after = newLine++
    } else if (inHunk && text.startsWith('-')) {
      kind = 'del'
      before = oldLine++
    } else if (inHunk && text.startsWith(' ')) {
      before = oldLine++
      after = newLine++
    }
    return { text, kind, before, after }
  })
}

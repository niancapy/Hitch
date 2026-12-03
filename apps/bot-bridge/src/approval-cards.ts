import type { BridgeApproval } from './daemon-client.js'

const plain = (content: string) => ({ tag: 'plain_text', content })
export function approvalCard(row: BridgeApproval) {
  const button = (decision: 'approved' | 'rejected') => ({
    tag: 'button', name: decision, text: plain(decision === 'approved' ? '批准' : '驳回'),
    type: decision === 'approved' ? 'primary' : 'danger',
    ...(decision === 'rejected' && { action_type: 'form_submit' }),
    value: { approval_id: row.id, decision },
  })
  return {
    header: { title: plain('待审批 · ' + row.action_summary) },
    elements: [
      { tag: 'div', text: plain(['approval_id: ' + row.id, 'source: ' + row.source, 'task_id: ' + (row.task_id ?? '无'),
        '载荷: ' + row.payload_json.slice(0, 600)].join('\n')) },
      { tag: 'action', actions: [button('approved')] },
      { tag: 'form', name: 'reject_form', elements: [
        { tag: 'input', name: 'decision_note', placeholder: plain('驳回理由') },
        { tag: 'action', actions: [button('rejected')] },
      ] },
    ],
  }
}
export function updatedCard(id: string, state: 'approved' | 'rejected' | 'conflict' | 'missing', note?: string) {
  const titles = { approved: '已批准', rejected: '已驳回', conflict: '审批已处理', missing: '审批不存在或已失效' }
  return { card: { type: 'raw', data: { header: { title: plain(titles[state]) },
    elements: [{ tag: 'div', text: plain(note ? id + '\n' + note : id) }] } } }
}

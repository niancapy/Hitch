import { useState, type ReactNode } from "react";
import type { InboxResolvePermissionParams, PermissionRequest, ThreadSummary, ThreadTurnParams } from "@hitch/protocol";
import { TicketInbox, type TicketInboxProps } from "../Inbox";
import { adapterDisplayName } from "../adapter";
import { Button, Textarea } from "../primitives";
import { ProposalCard, type ProposalItem, type ResolveProposal } from "./ProposalCard";
import type { ThreadApprovalBarProps } from "./ThreadApprovalBar";

export type ApprovalReceipt = Pick<PermissionRequest, "request_id" | "thread_id" | "node_id" | "tool_name"> & {
  decision: InboxResolvePermissionParams["decision"];
};

type Props = TicketInboxProps & Pick<ThreadApprovalBarProps, "requests" | "drafts" | "onDraft" | "onResolve" | "pendingRequestIds" | "busy"> & {
  error: ReactNode;
  proposals?: ProposalItem[];
  onResolveProposal?: ResolveProposal;
  threads: ThreadSummary[];
  receipts: ApprovalReceipt[];
  onJumpToThread: (thread: ThreadSummary, request?: PermissionRequest) => void;
  onCancel: (params: ThreadTurnParams) => void;
};

const decisions = {
  allow_once: "允许一次", allow_always: "始终允许", reject_once: "拒绝并继续",
  reject_always: "始终拒绝", cancel_turn: "中止本轮",
};

export function SidebarApprovalPanel({ requests, threads, drafts, receipts, error, busy, pendingRequestIds,
  proposals = [], tickets = [], onOpenTicket, onResolveProposal, onDraft, onResolve, onJumpToThread, onCancel }: Props) {
  const [all, setAll] = useState(false);
  const rows = all ? [...requests, ...receipts.filter(r => !requests.some(p => p.request_id === r.request_id))] : requests;
  return <section className="sidebar-approvals" aria-label="跨会话审批">
    <div className="orca-section-bar">
      <strong>审批待办 · {requests.length + proposals.length + tickets.length}</strong>
      <div role="group" aria-label="审批筛选">
        <Button aria-pressed={!all} onClick={() => setAll(false)}>待处理</Button>
        <Button aria-pressed={all} onClick={() => setAll(true)}>全部</Button>
      </div>
    </div>
    {error}
    <div className="orca-projects-scroll">
      <TicketInbox tickets={tickets} onOpenTicket={onOpenTicket} />
      {proposals.map(item => <ProposalCard key={item.proposal_id} item={item} onResolve={onResolveProposal} busy={busy} />)}
      {!tickets.length && !proposals.length && !rows.length && <p className="meta">当前没有待处理的权限请求</p>}
      {rows.map(row => {
        const { request_id, node_id, thread_id } = row;
        const request = "options" in row ? row : undefined;
        const thread = threads.find(t => t.thread_id === thread_id && t.origin_node_id === node_id);
        const disabled = busy || pendingRequestIds?.has(request_id);
        const reason = drafts[request_id]?.trim();
        return <article key={request_id} className="approval-card">
          <button type="button" className="approval-target" data-close-sidebar
            aria-label={"回到原会话 · " + row.tool_name} disabled={!thread}
            onClick={() => thread && onJumpToThread(thread, request)}>
            <strong>{row.tool_name}</strong>
            <small>{node_id} / {thread_id} · {thread && adapterDisplayName(thread.adapter)} {thread?.workspace_path}</small>
            {request && <code>{request.summary}</code>}
          </button>
          {"decision" in row && <small>{decisions[row.decision]}</small>}
          {request && <>
            <Textarea rows={2} aria-label={"拒绝理由 " + request_id} placeholder="拒绝理由（可选）"
              value={drafts[request_id] ?? ""} disabled={disabled} onChange={e => onDraft(request_id, e.target.value)} />
            <div className="approval-card-actions">
              {(["allow_once", "allow_always", "reject_once"] as const).map(decision =>
                <Button key={decision} className={decision === "allow_once" ? "primary" : ""}
                  disabled={disabled || !request.options.includes(decision)}
                  onClick={() => void onResolve({ target_node_id: node_id, request_id, decision,
                    ...(decision === "reject_once" && reason ? { reason } : {}) })}>
                  {decisions[decision]}
                </Button>)}
              <Button className="danger" disabled={disabled}
                onClick={() => onCancel({ target_node_id: node_id, thread_id, turn_id: request.turn_id })}>
                中止本轮
              </Button>
            </div>
          </>}
        </article>;
      })}
    </div>
  </section>;
}

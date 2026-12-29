import { useState } from "react";
import type {
  InboxItem, InboxResolvePermissionParams, PermissionRequest, ProjectSummary, ThreadSummary, ThreadTurnParams,
} from "@hitch/protocol";
import { adapterDisplayName } from "./adapter";
import {
  IconCheck, IconCheckCircle, IconInbox, IconShieldAlert,
} from "./icons";
import type { Device } from "./Settings";
import { Badge, Button, Card, Textarea } from "./primitives";
import { ProposalCard, type ProposalItem, type ResolveProposal } from "./components/ProposalCard";

export type InboxAlertItem = Exclude<InboxItem, { kind: "permission" }>;

type InboxFilter = "all" | "permission" | "proposal";

type InboxProps = {
  requests: PermissionRequest[];
  threads: ThreadSummary[];
  drafts: Record<string, string>;
  onDraft: (id: string, reason: string) => void;
  onResolve: (params: InboxResolvePermissionParams) => void | Promise<unknown>;
  onCancel: (params: ThreadTurnParams) => void;
  busy: boolean;
  pendingRequestIds?: ReadonlySet<string>;
  alerts?: InboxAlertItem[];
  onResolveProposal?: ResolveProposal;
  projects?: ProjectSummary[];
  nodes?: Device[];
  onJumpToIssue?: (projectId: string, issueId: string) => void;
};

export function Inbox({
  requests, drafts, threads, onDraft, onResolve, onCancel, busy, pendingRequestIds,
  alerts = [], onResolveProposal,
}: InboxProps) {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const proposals = alerts.filter((item): item is ProposalItem => "proposal_id" in item);
  const totalCount = requests.length + proposals.length;

  const visibleRequests = filter === "all" || filter === "permission" ? requests : [];
  const showProposals = filter === "all" || filter === "proposal";
  const visibleCount = visibleRequests.length + (showProposals ? proposals.length : 0);

  return <div className="page inbox-page">
    <header className="wb-header row flex-wrap">
      <div className="row grow">
        <span className="wb-header-icon" aria-hidden="true"><IconInbox size={18} /></span>
        <h1>待审批与全局待办</h1>
        <Badge>{totalCount}</Badge>
      </div>
      <div className="inbox-filters row flex-wrap" role="group" aria-label="收件箱筛选">
        <Button
          className="inbox-filter-pill"
          aria-pressed={filter === "all"}
          onClick={() => setFilter("all")}
        >
          全部 {totalCount}
        </Button>
        {(proposals.length > 0 || filter === "proposal") && <Button className="inbox-filter-pill"
          aria-pressed={filter === "proposal"} onClick={() => setFilter("proposal")}>
          提案 {proposals.length}
        </Button>}
        <Button
          className="inbox-filter-pill"
          aria-pressed={filter === "permission"}
          onClick={() => setFilter("permission")}
        >
          <span className={"status-dot " + (requests.length ? "warn" : "")} aria-hidden="true" />
          权限审批 {requests.length}
        </Button>
      </div>
    </header>

    {!totalCount && <div className="wb-empty">
      <IconCheckCircle size={24} />
      <p>当前没有待处理的权限请求</p>
    </div>}

    {totalCount > 0 && visibleCount === 0 && <div className="wb-empty">
      <IconInbox size={22} />
      <p className="meta">当前筛选分类下暂无待办项。</p>
    </div>}

    {proposals.map(item => <div key={item.proposal_id} hidden={!showProposals}>
      <ProposalCard item={item} onResolve={onResolveProposal} busy={busy} />
    </div>)}

    {visibleRequests.map(request => {
      const { request_id, thread_id, node_id, turn_id, options } = request;
      const thread = threads.find(t => t.thread_id === thread_id);
      const reason = drafts[request_id]?.trim();
      const target = { target_node_id: node_id, request_id };
      const resolving = Boolean(busy || pendingRequestIds?.has(request_id));
      return <Card key={request_id}>
        <div className="row flex-wrap">
          <span className="status-dot warn" aria-hidden="true" />
          <h2 className="grow">{request.tool_name}</h2>
          <span className="badge badge-warn"><IconShieldAlert size={12} /> Permission</span>
        </div>
        <p className="meta tabular">
          {node_id} / {thread_id} · {thread && adapterDisplayName(thread.adapter)} {thread?.workspace_path}
        </p>
        <pre>{request.summary}</pre>
        <Textarea aria-label={"拒绝理由 " + request_id} placeholder="拒绝理由（可选）" rows={2}
          disabled={resolving}
          value={drafts[request_id] ?? ""} onChange={e => onDraft(request_id, e.target.value)} />
        <div className="row flex-wrap">
          <Button className="primary" disabled={resolving || !options.includes("allow_once")}
            onClick={() => { if (!resolving) void onResolve({ ...target, decision: "allow_once" }); }}>
            <IconCheck size={14} />允许本次
          </Button>
          <Button className="subtle-outline" disabled={resolving || !options.includes("reject_once")}
            onClick={() => { if (!resolving) void onResolve({ ...target, decision: "reject_once", ...(reason && { reason }) }); }}>
            拒绝并继续
          </Button>
          <Button className="danger danger-outline" disabled={busy} onClick={() => onCancel({ thread_id, turn_id })}>
            中止本轮
          </Button>
        </div>
      </Card>;
    })}
  </div>;
}

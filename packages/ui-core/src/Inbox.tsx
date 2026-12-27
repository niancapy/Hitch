import { useState } from "react";
import type {
  InboxItem, InboxResolvePermissionParams, PermissionRequest, ProjectSummary, ThreadSummary, ThreadTurnParams,
} from "@hitch/protocol";
import { adapterDisplayName } from "./adapter";
import {
  IconAlertTriangle, IconCheck, IconCheckCircle, IconExternalLink, IconInbox, IconRocket,
  IconShieldAlert,
} from "./icons";
import type { Device } from "./Settings";
import { Badge, Button, Card, Textarea } from "./primitives";
import { ProposalCard, type ProposalItem, type ResolveProposal } from "./components/ProposalCard";

export type InboxAlertItem = Exclude<InboxItem, { kind: "permission" }>;

type InboxFilter = "all" | "permission" | "loop_halted" | "review_ready" | "proposal";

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
  alerts = [], projects = [], nodes = [], onJumpToIssue, onResolveProposal,
}: InboxProps) {
  const [filter, setFilter] = useState<InboxFilter>("all");
  const haltedAlerts = alerts.filter(
    (item): item is Extract<InboxAlertItem, { kind: "loop_halted" }> => item.kind === "loop_halted",
  );
  const reviewAlerts = alerts.filter(
    (item): item is Extract<InboxAlertItem, { kind: "review_ready" }> => item.kind === "review_ready",
  );
  const totalCount = requests.length + alerts.length;
  const proposals = alerts.filter((item): item is ProposalItem => "proposal_id" in item);
  const projectName = (id: string) => projects.find(p => p.project_id === id)?.name ?? id;
  const nodeName = (id: string) => nodes.find(n => n.id === id)?.name ?? id;

  const visibleRequests = filter === "all" || filter === "permission" ? requests : [];
  const visibleHalted = filter === "all" || filter === "loop_halted" ? haltedAlerts : [];
  const visibleReview = filter === "all" || filter === "review_ready" ? reviewAlerts : [];
  const showProposals = filter === "all" || filter === "proposal";
  const visibleCount = visibleRequests.length + visibleHalted.length + visibleReview.length
    + (showProposals ? proposals.length : 0);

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
        <Button
          className="inbox-filter-pill"
          aria-pressed={filter === "loop_halted"}
          onClick={() => setFilter("loop_halted")}
        >
          <span className={"status-dot " + (haltedAlerts.length ? "danger" : "")} aria-hidden="true" />
          返工熔断 {haltedAlerts.length}
        </Button>
        <Button
          className="inbox-filter-pill"
          aria-pressed={filter === "review_ready"}
          onClick={() => setFilter("review_ready")}
        >
          <span className={"status-dot " + (reviewAlerts.length ? "success" : "")} aria-hidden="true" />
          门禁待放行 {reviewAlerts.length}
        </Button>
      </div>
    </header>

    {!totalCount && <div className="wb-empty">
      <IconCheckCircle size={24} />
      <p>当前没有待处理的权限请求或看板告警</p>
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

    {visibleHalted.map(item => <Card key={"loop_halted:" + item.issue_id}>
      <div className="row flex-wrap">
        <span className="status-dot danger" aria-hidden="true" />
        <h2 className="grow">{item.title}</h2>
        <span className="badge badge-danger"><IconAlertTriangle size={12} /> Loop Halted · 返工 {item.auto_retry_count} 次</span>
      </div>
      <p className="meta">工程：{projectName(item.project_id)} · 卡片：{item.issue_id}</p>
      <pre>{item.reason}</pre>
      <div className="row flex-wrap">
        <Button className="primary" onClick={() => onJumpToIssue?.(item.project_id, item.issue_id)}>
          <IconExternalLink size={14} />跳转到该看板卡片
        </Button>
      </div>
    </Card>)}

    {visibleReview.map(item => <Card key={"review_ready:" + item.issue_id}>
      <div className="row flex-wrap">
        <span className="status-dot success" aria-hidden="true" />
        <h2 className="grow">{item.title}</h2>
        <span className="badge badge-success"><IconCheckCircle size={12} /> Review Ready · 门禁已通过</span>
      </div>
      <p className="meta">工程：{projectName(item.project_id)} · 卡片：{item.issue_id}</p>
      {item.verify_receipt && <div className="row flex-wrap">
        <Badge>执行节点: {nodeName(item.verify_receipt.executed_on_node)}</Badge>
        <span className="badge" title={item.verify_receipt.git_tree_oid}>
          tree: {item.verify_receipt.git_tree_oid.slice(0, 10)}
        </span>
        <Badge>exit {item.verify_receipt.exit_code}</Badge>
        <Badge>{item.verify_receipt.duration_ms} ms</Badge>
      </div>}
      <div className="row flex-wrap">
        <Button className="primary" onClick={() => onJumpToIssue?.(item.project_id, item.issue_id)}>
          <IconRocket size={14} />前往看板 Ship &amp; Done
        </Button>
      </div>
    </Card>)}
  </div>;
}

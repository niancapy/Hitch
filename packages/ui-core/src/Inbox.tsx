import { AlertTriangle, CheckCircle2, ExternalLink, Rocket } from "lucide-react";
import type {
  InboxItem, InboxResolvePermissionParams, PermissionRequest, ProjectSummary, ThreadSummary, ThreadTurnParams,
} from "@hitch/protocol";
import type { Device } from "./Settings";
import { Badge, Button, Card, Textarea } from "./primitives";
import { adapterKey } from "./Composer";

export type InboxAlertItem = Exclude<InboxItem, { kind: "permission" }>;

type InboxProps = {
  requests: PermissionRequest[];
  threads: ThreadSummary[];
  drafts: Record<string, string>;
  onDraft: (id: string, reason: string) => void;
  onResolve: (params: InboxResolvePermissionParams) => void;
  onCancel: (params: ThreadTurnParams) => void;
  busy: boolean;
  alerts?: InboxAlertItem[];
  projects?: ProjectSummary[];
  nodes?: Device[];
  onJumpToIssue?: (projectId: string, issueId: string) => void;
};

export function Inbox({
  requests, drafts, threads, onDraft, onResolve, onCancel, busy,
  alerts = [], projects = [], nodes = [], onJumpToIssue,
}: InboxProps) {
  const haltedAlerts = alerts.filter(
    (item): item is Extract<InboxAlertItem, { kind: "loop_halted" }> => item.kind === "loop_halted",
  );
  const reviewAlerts = alerts.filter(
    (item): item is Extract<InboxAlertItem, { kind: "review_ready" }> => item.kind === "review_ready",
  );
  const totalCount = requests.length + alerts.length;
  const projectName = (id: string) => projects.find(p => p.project_id === id)?.name ?? id;
  const nodeName = (id: string) => nodes.find(n => n.id === id)?.name ?? id;

  return <div className="page">
    <div className="row flex-wrap">
      <h1 className="grow">待审批与全局待办 <Badge>{totalCount}</Badge></h1>
      <div className="row flex-wrap">
        <Badge>权限审批 {requests.length}</Badge>
        <span className={"badge" + (haltedAlerts.length ? " badge-danger" : "")}>
          返工熔断 {haltedAlerts.length}
        </span>
        <span className={"badge" + (reviewAlerts.length ? " badge-success" : "")}>
          门禁待放行 {reviewAlerts.length}
        </span>
      </div>
    </div>

    {!totalCount && <p>当前没有待处理的权限请求或看板告警</p>}

    {requests.map(request => {
      const { request_id, thread_id, node_id, turn_id, options } = request;
      const thread = threads.find(t => t.thread_id === thread_id);
      const reason = drafts[request_id]?.trim();
      const target = { target_node_id: node_id, request_id };
      return <Card key={request_id}>
        <div className="row flex-wrap">
          <h2 className="grow">{request.tool_name}</h2>
          <Badge>Permission</Badge>
        </div>
        <p className="meta">{node_id} / {thread_id} · {thread && adapterKey(thread.adapter)} {thread?.workspace_path}</p>
        <pre>{request.summary}</pre>
        <Textarea aria-label={"拒绝理由 " + request_id} placeholder="拒绝理由（可选）" rows={2}
          value={drafts[request_id] ?? ""} onChange={e => onDraft(request_id, e.target.value)} />
        <div className="row flex-wrap">
          <Button className="primary" disabled={busy || !options.includes("allow_once")}
            onClick={() => onResolve({ ...target, decision: "allow_once" })}>允许本次</Button>
          <Button disabled={busy || !options.includes("reject_once")}
            onClick={() => onResolve({ ...target, decision: "reject_once", ...(reason && { reason }) })}>拒绝并继续</Button>
          <Button className="danger" disabled={busy} onClick={() => onCancel({ thread_id, turn_id })}>中止本轮</Button>
        </div>
      </Card>;
    })}

    {haltedAlerts.map(item => <Card key={"loop_halted:" + item.issue_id}>
      <div className="row flex-wrap">
        <h2 className="grow">{item.title}</h2>
        <span className="badge badge-danger"><AlertTriangle /> Loop Halted · 返工 {item.auto_retry_count} 次</span>
      </div>
      <p className="meta">工程：{projectName(item.project_id)} · 卡片：{item.issue_id}</p>
      <pre>{item.reason}</pre>
      <div className="row flex-wrap">
        <Button className="primary" onClick={() => onJumpToIssue?.(item.project_id, item.issue_id)}>
          <ExternalLink />跳转到该看板卡片
        </Button>
      </div>
    </Card>)}

    {reviewAlerts.map(item => <Card key={"review_ready:" + item.issue_id}>
      <div className="row flex-wrap">
        <h2 className="grow">{item.title}</h2>
        <span className="badge badge-success"><CheckCircle2 /> Review Ready · 门禁已通过</span>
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
          <Rocket />前往看板 Ship &amp; Done
        </Button>
      </div>
    </Card>)}
  </div>;
}

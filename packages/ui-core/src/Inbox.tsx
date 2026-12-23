import type { PermissionRequest, ResolvePermissionParams, ThreadSummary, ThreadTurnParams } from "@hitch/protocol";
import { Badge, Button, Card, Textarea } from "./primitives";
import { adapterKey } from "./Composer";

type InboxProps = {
  requests: PermissionRequest[];
  threads: ThreadSummary[];
  drafts: Record<string, string>;
  onDraft: (id: string, reason: string) => void;
  onResolve: (params: ResolvePermissionParams & { reason?: string }) => void;
  onCancel: (params: ThreadTurnParams) => void;
  busy: boolean;
};

export function Inbox({ requests, drafts, threads, onDraft, onResolve, onCancel, busy }: InboxProps) {
  return <div className="page">
    <h1>待审批 <Badge>{requests.length}</Badge></h1>
    {!requests.length && <p>当前没有待处理的权限请求</p>}
    {requests.map(request => {
      const { request_id, thread_id, node_id, turn_id, options } = request;
      const thread = threads.find(t => t.thread_id === thread_id);
      const reason = drafts[request_id]?.trim();
      const target = { target_node_id: node_id, request_id };
      return <Card key={request_id}>
        <h2>{request.tool_name}</h2>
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
  </div>;
}

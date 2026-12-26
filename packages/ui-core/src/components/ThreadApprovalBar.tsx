import { useEffect, useState } from "react";
import type { InboxResolvePermissionParams, PermissionDecision, PermissionRequest } from "@hitch/protocol";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconShieldAlert,
  IconShieldCheck,
} from "../icons";
import { Button, Input } from "../primitives";

export type ThreadApprovalBarProps = {
  requests: PermissionRequest[];
  drafts: Record<string, string>;
  onDraft: (requestId: string, reason: string) => void;
  onResolve: (params: InboxResolvePermissionParams) => void | Promise<unknown>;
  busy?: boolean;
};

function resolveRejectDecision(options: readonly PermissionDecision[]): PermissionDecision | null {
  if (options.includes("reject_once")) return "reject_once";
  if (options.includes("reject_always")) return "reject_always";
  return null;
}

export function ThreadApprovalBar({
  requests,
  drafts,
  onDraft,
  onResolve,
  busy = false,
}: ThreadApprovalBarProps) {
  const [selectedId, setSelectedId] = useState<string>(() => requests[0]?.request_id ?? "");

  useEffect(() => {
    if (!requests.length) {
      if (selectedId) setSelectedId("");
      return;
    }
    if (!requests.some(item => item.request_id === selectedId)) {
      setSelectedId(requests[0]!.request_id);
    }
  }, [requests, selectedId]);

  if (!requests.length) return null;

  const activeIndex = Math.max(
    0,
    requests.findIndex(item => item.request_id === selectedId),
  );
  const current = requests[activeIndex] ?? requests[0]!;
  const { request_id, node_id, tool_name, summary, options } = current;
  const reasonDraft = drafts[request_id] ?? "";
  const trimmedReason = reasonDraft.trim();
  const target = { target_node_id: node_id, request_id };
  const allowOnceEnabled = options.includes("allow_once");
  const allowAlwaysEnabled = options.includes("allow_always");
  const rejectDecision = resolveRejectDecision(options);
  const total = requests.length;

  return (
    <section
      className="approval-bar"
      role="region"
      aria-label="当前会话待审批"
      aria-live="polite"
    >
      <div className="approval-bar-header">
        <div className="approval-bar-title-group">
          <span className="status-dot warn" aria-hidden="true" />
          <IconShieldAlert size={15} className="approval-bar-icon" />
          <span className="approval-bar-title">等待审批</span>
          <code className="approval-bar-tool" title={tool_name}>
            {tool_name}
          </code>
        </div>
        <div className="approval-bar-meta">
          <span className="badge badge-warn tabular approval-bar-count">
            {total > 1 ? `${activeIndex + 1} / ${total} 待审批` : "1 项待审批"}
          </span>
          {total > 1 && (
            <div className="approval-bar-pager" role="group" aria-label="切换待审批项">
              <Button
                className="approval-bar-nav"
                aria-label="上一条待审批"
                title="上一条待审批"
                disabled={busy || activeIndex === 0}
                onClick={() => {
                  const prev = requests[activeIndex - 1];
                  if (prev) setSelectedId(prev.request_id);
                }}
              >
                <IconChevronLeft size={13} />
              </Button>
              <Button
                className="approval-bar-nav"
                aria-label="下一条待审批"
                title="下一条待审批"
                disabled={busy || activeIndex >= total - 1}
                onClick={() => {
                  const next = requests[activeIndex + 1];
                  if (next) setSelectedId(next.request_id);
                }}
              >
                <IconChevronRight size={13} />
              </Button>
            </div>
          )}
        </div>
      </div>

      <pre className="approval-bar-summary">{summary}</pre>

      <div className="approval-bar-footer">
        <div className="approval-bar-reason">
          <Input
            aria-label={"审批拒绝理由 " + request_id}
            placeholder="拒绝理由（可选）"
            value={reasonDraft}
            disabled={busy}
            onChange={e => onDraft(request_id, e.target.value)}
          />
        </div>
        <div className="approval-bar-actions">
          <Button
            className="primary approval-action-btn"
            disabled={busy || !allowOnceEnabled}
            onClick={() => void onResolve({ ...target, decision: "allow_once" })}
          >
            <IconCheck size={13.5} />
            <span>允许一次</span>
          </Button>
          <Button
            className="subtle-outline approval-action-btn"
            disabled={busy || !allowAlwaysEnabled}
            title={allowAlwaysEnabled ? "本会话始终允许该工具" : "当前工具仅支持单次放行"}
            onClick={() => void onResolve({ ...target, decision: "allow_always" })}
          >
            <IconShieldCheck size={13.5} />
            <span>始终允许</span>
          </Button>
          <Button
            className="danger danger-outline approval-action-btn"
            disabled={busy || !rejectDecision}
            onClick={() => {
              if (!rejectDecision) return;
              void onResolve({
                ...target,
                decision: rejectDecision,
                ...(trimmedReason ? { reason: trimmedReason } : {}),
              });
            }}
          >
            <IconClose size={13.5} />
            <span>拒绝</span>
          </Button>
        </div>
      </div>
    </section>
  );
}

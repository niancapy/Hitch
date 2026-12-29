import { useEffect, useRef, useState } from "react";
import type {
  AdapterKind,
  InboxResolvePermissionParams,
  PermissionDecision,
  PermissionMode,
  PermissionRequest,
} from "@hitch/protocol";
import {
  IconCheck,
  IconChevronLeft,
  IconChevronRight,
  IconClose,
  IconFileCode,
  IconShieldAlert,
  IconShieldCheck,
} from "../icons";
import { Button, Input } from "../primitives";

export const APPROVAL_AUTO_SWITCH_GUARD_MS = 400;

export type ApprovalSwitchGuard = {
  requestId: string;
  untilMs: number;
};

export type ThreadApprovalBarProps = {
  requests: PermissionRequest[];
  adapter?: AdapterKind;
  permissionMode?: PermissionMode;
  drafts: Record<string, string>;
  onDraft: (requestId: string, reason: string) => void;
  onResolve: (params: InboxResolvePermissionParams) => void | Promise<unknown>;
  busy?: boolean;
  pendingRequestIds?: ReadonlySet<string>;
  switchGuard?: ApprovalSwitchGuard | null;
  onClearSwitchGuard?: (requestId: string) => void;
  onActiveRequestChange?: (requestId: string) => void;
};

type ParsedApprovalSummary = {
  command: string | null;
  filePath: string | null;
  explanation: string | null;
  prettyJson: string;
};

function readNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

function parseApprovalSummary(raw: string): ParsedApprovalSummary | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const root = parsed as Record<string, unknown>;
    const sources: Record<string, unknown>[] = [root];
    for (const nestedKey of ["input", "arguments", "params"]) {
      const nested = root[nestedKey];
      if (nested && typeof nested === "object" && !Array.isArray(nested)) {
        sources.push(nested as Record<string, unknown>);
      }
    }
    let command: string | null = null;
    let filePath: string | null = null;
    let explanation: string | null = null;
    for (const source of sources) {
      command ??= readNonEmptyString(source, ["command", "cmd"]);
      filePath ??= readNonEmptyString(source, ["file_path", "path", "filePath", "target_file"]);
      explanation ??= readNonEmptyString(source, ["explanation", "description", "reason", "summary"]);
    }
    if (!command && !filePath) return null;
    return {
      command,
      filePath,
      explanation,
      prettyJson: JSON.stringify(parsed, null, 2),
    };
  } catch {
    return null;
  }
}

function resolveRejectDecision(options: readonly PermissionDecision[]): PermissionDecision | null {
  if (options.includes("reject_once")) return "reject_once";
  if (options.includes("reject_always")) return "reject_always";
  return null;
}

export function ThreadApprovalBar({
  requests,
  adapter,
  permissionMode,
  drafts,
  onDraft,
  onResolve,
  busy = false,
  pendingRequestIds,
  switchGuard,
  onClearSwitchGuard,
  onActiveRequestChange,
}: ThreadApprovalBarProps) {
  const [selectedId, setSelectedId] = useState<string>(() => requests[0]?.request_id ?? "");
  const [switchGuardedId, setSwitchGuardedId] = useState<string | null>(null);
  const prevActiveIdRef = useRef<string>(requests[0]?.request_id ?? "");
  const activeIdRef = useRef<string>(requests[0]?.request_id ?? "");
  const pointerDownRequestIdRef = useRef<string | null>(null);
  const switchGuardUntilRef = useRef<{ requestId: string; until: number } | null>(null);
  const clearedExternalGuardKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!requests.length) {
      if (selectedId) setSelectedId("");
      return;
    }
    if (!requests.some(item => item.request_id === selectedId)) {
      setSelectedId(requests[0]!.request_id);
    }
  }, [requests, selectedId]);

  const hasRequests = requests.length > 0;
  const activeIndex = hasRequests
    ? Math.max(
        0,
        requests.findIndex(item => item.request_id === selectedId),
      )
    : -1;
  const current = hasRequests ? (requests[activeIndex] ?? requests[0]!) : null;
  const currentRequestId = current?.request_id ?? "";

  if (!currentRequestId) {
    prevActiveIdRef.current = "";
    activeIdRef.current = "";
    pointerDownRequestIdRef.current = null;
    switchGuardUntilRef.current = null;
  } else {
    const prevId = prevActiveIdRef.current;
    if (prevId && prevId !== currentRequestId) {
      const previousDisappeared = !requests.some(item => item.request_id === prevId);
      if (previousDisappeared) {
        switchGuardUntilRef.current = {
          requestId: currentRequestId,
          until: Date.now() + APPROVAL_AUTO_SWITCH_GUARD_MS,
        };
      }
    }
    prevActiveIdRef.current = currentRequestId;
    activeIdRef.current = currentRequestId;
    if (switchGuard && switchGuard.requestId === currentRequestId && switchGuard.untilMs > Date.now()) {
      const externalKey = `${switchGuard.requestId}@${switchGuard.untilMs}`;
      if (clearedExternalGuardKeyRef.current !== externalKey) {
        const existingUntil =
          switchGuardUntilRef.current?.requestId === currentRequestId
            ? switchGuardUntilRef.current.until
            : 0;
        if (switchGuard.untilMs > existingUntil) {
          switchGuardUntilRef.current = {
            requestId: currentRequestId,
            until: switchGuard.untilMs,
          };
        }
      }
    }
  }

  useEffect(() => {
    if (currentRequestId) {
      onActiveRequestChange?.(currentRequestId);
    }
  }, [currentRequestId, onActiveRequestChange]);

  useEffect(() => {
    if (!currentRequestId) {
      setSwitchGuardedId(null);
      return;
    }
    const guard = switchGuardUntilRef.current;
    if (!guard || guard.requestId !== currentRequestId) {
      setSwitchGuardedId(prev => (prev === null ? prev : null));
      return;
    }
    const remaining = guard.until - Date.now();
    if (remaining <= 0) {
      switchGuardUntilRef.current = null;
      setSwitchGuardedId(null);
      return;
    }
    setSwitchGuardedId(currentRequestId);
    const timer = window.setTimeout(() => {
      if (switchGuardUntilRef.current?.requestId === currentRequestId) {
        switchGuardUntilRef.current = null;
      }
      if (pointerDownRequestIdRef.current && pointerDownRequestIdRef.current !== currentRequestId) {
        pointerDownRequestIdRef.current = null;
      }
      setSwitchGuardedId(prev => (prev === currentRequestId ? null : prev));
    }, remaining);
    return () => window.clearTimeout(timer);
  }, [currentRequestId, switchGuard?.requestId, switchGuard?.untilMs]);

  if (!current) return null;

  const { request_id, node_id, tool_name, summary, options } = current;
  const structuredSummary = parseApprovalSummary(summary);
  const isStdioAcp = adapter !== undefined && adapter.slot !== "builtin_pi" && adapter.slot !== "system_pi";
  const reasonDraft = drafts[request_id] ?? "";
  const trimmedReason = reasonDraft.trim();
  const target = { target_node_id: node_id, request_id };
  const allowOnceEnabled = options.includes("allow_once");
  const allowAlwaysEnabled = options.includes("allow_always");
  const rejectDecision = resolveRejectDecision(options);
  const total = requests.length;
  const isResolving = Boolean(busy || pendingRequestIds?.has(request_id));
  const guardNow = switchGuardUntilRef.current;
  const isSwitchGuarded = Boolean(
    (guardNow && guardNow.requestId === request_id && Date.now() < guardNow.until) ||
      switchGuardedId === request_id,
  );
  const actionDisabled = isResolving || isSwitchGuarded;

  function clearSwitchGuardFor(targetId: string) {
    if (switchGuard?.requestId === targetId) {
      clearedExternalGuardKeyRef.current = `${switchGuard.requestId}@${switchGuard.untilMs}`;
      onClearSwitchGuard?.(targetId);
    }
    if (switchGuardUntilRef.current?.requestId === targetId) {
      switchGuardUntilRef.current = null;
    }
    if (pointerDownRequestIdRef.current && pointerDownRequestIdRef.current !== targetId) {
      pointerDownRequestIdRef.current = null;
    }
    setSwitchGuardedId(prev => (prev === targetId ? null : prev));
  }

  function submitDecision(expectedRequestId: string, params: InboxResolvePermissionParams) {
    const downId = pointerDownRequestIdRef.current;
    pointerDownRequestIdRef.current = null;
    if (expectedRequestId !== activeIdRef.current) return;
    if (isResolving) return;
    if (downId !== null && downId !== expectedRequestId) return;
    const guard = switchGuardUntilRef.current;
    if (guard && guard.requestId === expectedRequestId && Date.now() < guard.until) return;
    void onResolve(params);
  }

  return (
    <section
      className="approval-bar"
      role="region"
      aria-label="当前会话待审批"
      aria-live="polite"
      onPointerDownCapture={() => {
        pointerDownRequestIdRef.current = request_id;
      }}
      onMouseDownCapture={() => {
        pointerDownRequestIdRef.current = request_id;
      }}
      onPointerCancelCapture={() => {
        pointerDownRequestIdRef.current = null;
      }}
    >
      <div className="approval-bar-header">
        <div key={`title:${request_id}`} className="approval-bar-title-group">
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

      {permissionMode === "auto" && (
        <p className="approval-bar-auto-note" role="note">
          当前为「帮我批准」模式；该操作超出工作区范围或属于需人工确认的敏感/高危操作
        </p>
      )}
      {permissionMode === "full_access" && (
        <p className="approval-bar-auto-note is-danger" role="note">
          当前为「完全访问」模式；底层引擎仍发起了人工审批兜底请求，请核对后再放行
        </p>
      )}

      {structuredSummary ? (
        <div key={`summary:${request_id}`} className="approval-bar-structured">
          {structuredSummary.command && (
            <pre className="approval-bar-command">
              <code>$ {structuredSummary.command}</code>
            </pre>
          )}
          {structuredSummary.filePath && (
            <div className="approval-bar-file">
              <IconFileCode size={13.5} />
              <code>{structuredSummary.filePath}</code>
            </div>
          )}
          {structuredSummary.explanation && (
            <p className="approval-bar-desc">{structuredSummary.explanation}</p>
          )}
          <details className="approval-bar-raw">
            <summary>查看原始参数</summary>
            <pre className="approval-bar-summary">{structuredSummary.prettyJson}</pre>
          </details>
        </div>
      ) : (
        <pre key={`summary:${request_id}`} className="approval-bar-summary">
          {summary}
        </pre>
      )}

      <div key={`footer:${request_id}`} className="approval-bar-footer">
        <div className="approval-bar-reason">
          <Input
            aria-label={"审批拒绝理由 " + request_id}
            placeholder="拒绝理由（可选）"
            value={reasonDraft}
            disabled={isResolving}
            onChange={e => {
              clearSwitchGuardFor(request_id);
              onDraft(request_id, e.target.value);
            }}
          />
          {isStdioAcp && (
            <span className="approval-bar-reason-hint">拒绝理由会记入时间线审计</span>
          )}
        </div>
        <div className="approval-bar-actions">
          <Button
            key={`allow-once:${request_id}`}
            data-request-id={request_id}
            className="primary approval-action-btn"
            disabled={actionDisabled || !allowOnceEnabled}
            onClick={() => submitDecision(request_id, { ...target, decision: "allow_once" })}
          >
            <IconCheck size={13.5} />
            <span>允许一次</span>
          </Button>
          <Button
            key={`allow-always:${request_id}`}
            data-request-id={request_id}
            className="subtle-outline approval-action-btn"
            disabled={actionDisabled || !allowAlwaysEnabled}
            title={allowAlwaysEnabled ? "本会话始终允许该工具" : "当前工具仅支持单次放行"}
            onClick={() => submitDecision(request_id, { ...target, decision: "allow_always" })}
          >
            <IconShieldCheck size={13.5} />
            <span>始终允许</span>
          </Button>
          <Button
            key={`reject:${request_id}`}
            data-request-id={request_id}
            className="danger danger-outline approval-action-btn"
            disabled={actionDisabled || !rejectDecision}
            onClick={() => {
              if (!rejectDecision) return;
              submitDecision(request_id, {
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

import { useEffect, useMemo, useState } from "react";
import type {
  TraceSpan, TraceSpanKind, TraceWaterfall, TraceWaterfallParams,
} from "@hitch/protocol";
import { adapterDisplayName } from "../adapter";
import {
  IconChevronDown, IconChevronRight, IconClock, IconCpu, IconGitBranch, IconObservability,
  IconSearch, IconServer, IconTrace,
} from "../icons";
import type { Device } from "../Settings";
import { Badge, Button, Input } from "../primitives";

export type TraceWaterfallIssueRef = {
  issue_id: string;
  title: string;
  deleted?: boolean;
};

export type TraceWaterfallPanelProps = {
  waterfall?: TraceWaterfall;
  nodes: Device[];
  issues?: TraceWaterfallIssueRef[];
  initialTraceId?: string;
  initialIssueId?: string;
  loading: boolean;
  busy?: boolean;
  error?: string;
  onQuery: (params: TraceWaterfallParams) => Promise<void> | void;
  onJumpToIssue?: (issueId: string) => void;
};

const SPAN_KIND_LABELS: Record<TraceSpanKind, string> = {
  thread: "thread",
  turn: "turn",
  worker_run: "worker_run",
  verify_gate: "verify_gate",
  artifact: "artifact",
  handoff: "handoff",
};

function formatDurationMs(ms: number) {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)} s (${Math.round(ms)} ms)`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = ((ms % 60_000) / 1000).toFixed(1);
  return `${minutes}m ${seconds}s (${Math.round(ms)} ms)`;
}

function isFailedStatus(status: string) {
  return /(fail|error|reject|rollback|cancel|timeout|halt|abort)/i.test(status);
}

function isSuccessStatus(status: string) {
  return /(ok|pass|complete|succeed|done|promoted)/i.test(status);
}

type OrderedSpan = {
  span: TraceSpan;
  depth: number;
};

function orderSpans(spans: TraceSpan[]): OrderedSpan[] {
  const byId = new Map(spans.map(span => [span.span_id, span]));
  const childrenByParent = new Map<string | null, TraceSpan[]>();
  for (const span of spans) {
    const parentKey = span.parent_span_id && byId.has(span.parent_span_id) && span.parent_span_id !== span.span_id
      ? span.parent_span_id
      : null;
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(span);
    childrenByParent.set(parentKey, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.started_at_ms - b.started_at_ms || a.span_id.localeCompare(b.span_id));
  }

  const visited = new Set<string>();
  const ordered: OrderedSpan[] = [];

  function walk(span: TraceSpan, depth: number) {
    if (visited.has(span.span_id)) return;
    visited.add(span.span_id);
    ordered.push({ span, depth });
    for (const child of childrenByParent.get(span.span_id) ?? []) {
      walk(child, Math.min(depth + 1, 6));
    }
  }

  for (const root of childrenByParent.get(null) ?? []) {
    walk(root, 0);
  }
  // Handle any disconnected cycles safely.
  for (const span of [...spans].sort((a, b) => a.started_at_ms - b.started_at_ms)) {
    if (!visited.has(span.span_id)) walk(span, 0);
  }
  return ordered;
}

export function TraceWaterfallPanel({
  waterfall, nodes, issues = [], initialTraceId = "", initialIssueId = "",
  loading, busy = false, error, onQuery, onJumpToIssue,
}: TraceWaterfallPanelProps) {
  const [traceIdInput, setTraceIdInput] = useState(initialTraceId);
  const [issueIdInput, setIssueIdInput] = useState(initialIssueId);
  const [includeRemote, setIncludeRemote] = useState(true);
  const [selectedNodeFilter, setSelectedNodeFilter] = useState("");
  const [expandedSpans, setExpandedSpans] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (initialTraceId) setTraceIdInput(initialTraceId);
  }, [initialTraceId]);

  useEffect(() => {
    if (initialIssueId) setIssueIdInput(initialIssueId);
  }, [initialIssueId]);

  useEffect(() => {
    setSelectedNodeFilter("");
    setExpandedSpans({});
  }, [waterfall?.trace_id]);

  const deviceById = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes]);
  const nodeLabel = (nodeId: string) => {
    const dev = deviceById.get(nodeId);
    return dev ? dev.name : nodeId;
  };
  const nodeHint = (nodeId: string) => {
    const dev = deviceById.get(nodeId);
    if (!dev) return nodeId;
    return dev.os ? `${dev.name} (${dev.os})` : dev.name;
  };

  const orderedSpans = useMemo(() => orderSpans(waterfall?.spans ?? []), [waterfall?.spans]);
  const visibleSpans = useMemo(
    () => selectedNodeFilter ? orderedSpans.filter(item => item.span.node_id === selectedNodeFilter) : orderedSpans,
    [orderedSpans, selectedNodeFilter],
  );

  const failedCount = useMemo(
    () => (waterfall?.spans ?? []).filter(s => isFailedStatus(s.status)).length,
    [waterfall?.spans],
  );

  const baseStart = waterfall?.started_at_ms ?? 0;
  const totalRange = waterfall
    ? Math.max(1, waterfall.ended_at_ms - waterfall.started_at_ms, waterfall.total_duration_ms)
    : 1;
  const disabled = loading || busy;

  function toggleSpan(spanId: string) {
    setExpandedSpans(current => ({ ...current, [spanId]: !current[spanId] }));
  }

  return <section className="stack" aria-label="分布式 Trace 瀑布流">
    <div className="wb-panel stack trace-query-card">
      <div className="row flex-wrap">
        <span className="wb-header-icon" aria-hidden="true"><IconObservability size={16} /></span>
        <h2 className="grow">跨节点分布式执行追踪（Trace Waterfall）</h2>
        <label className="row profile-choice">
          <Input type="checkbox" checked={includeRemote} disabled={disabled}
            onChange={e => setIncludeRemote(e.target.checked)} />
          <span>聚合远端节点</span>
        </label>
      </div>

      <div className="trace-query-grid">
        <form className="trace-query-form" onSubmit={event => {
          event.preventDefault();
          const trace_id = traceIdInput.trim();
          if (!trace_id || disabled) return;
          void onQuery({ trace_id, include_remote_nodes: includeRemote });
        }}>
          <label>按 Trace ID 查询
            <Input aria-label="Trace ID" value={traceIdInput} disabled={disabled}
              onChange={e => setTraceIdInput(e.target.value)}
              placeholder="输入 trace_id，例如 tr-01..." />
          </label>
          <Button type="submit" className="primary" disabled={disabled || !traceIdInput.trim()}>
            <IconSearch size={14} />查询 Trace
          </Button>
        </form>

        <form className="trace-query-form" onSubmit={event => {
          event.preventDefault();
          const issue_id = issueIdInput.trim();
          if (!issue_id || disabled) return;
          void onQuery({ issue_id, include_remote_nodes: includeRemote });
        }}>
          <label>按看板卡片 ID 查询
            <Input aria-label="卡片 ID" list="hitch-trace-issues" value={issueIdInput} disabled={disabled}
              onChange={e => setIssueIdInput(e.target.value)}
              placeholder="输入 issue_id，例如 iss-..." />
            {!!issues.length && <datalist id="hitch-trace-issues">
              {issues.filter(i => !i.deleted).map(issue => (
                <option key={issue.issue_id} value={issue.issue_id}>{issue.title}</option>
              ))}
            </datalist>}
          </label>
          <Button type="submit" className="subtle-outline" disabled={disabled || !issueIdInput.trim()}>
            <IconGitBranch size={14} />按卡片查询
          </Button>
        </form>
      </div>
    </div>

    {error && <div role="alert">{error}</div>}
    {loading && <p className="meta" role="status">正在聚合跨节点 Trace 瀑布流…</p>}

    {!loading && !waterfall && !error && <div className="wb-empty">
      <IconTrace size={24} />
      <p className="meta">
        请输入 <code>trace_id</code> 或 <code>issue_id</code> 查询，或在看板卡片详情中点击「展开执行追踪瀑布流（Trace）」一键定位跨节点执行链路。
      </p>
    </div>}

    {waterfall && <>
      <div className="obs-kpi-strip" role="region" aria-label="Trace 指标摘要">
        <div className="obs-kpi-cell">
          <span className="meta">Trace ID</span>
          <strong className="obs-kpi-mono"><code>{waterfall.trace_id}</code></strong>
        </div>
        <div className="obs-kpi-cell">
          <span className="meta">执行耗时</span>
          <strong className="obs-kpi-value accent tabular">
            <IconClock size={14} /> 总耗时 {formatDurationMs(waterfall.total_duration_ms)}
          </strong>
        </div>
        <div className="obs-kpi-cell">
          <span className="meta">Span 数量</span>
          <strong className="obs-kpi-value tabular">{waterfall.spans.length} Spans</strong>
        </div>
        <div className="obs-kpi-cell">
          <span className="meta">异常 Span</span>
          <strong className={"obs-kpi-value tabular " + (failedCount > 0 ? "danger" : "success")}>{failedCount}</strong>
        </div>
      </div>

      <div className="wb-panel stack trace-summary">
        <div className="trace-nodes-bar" role="group" aria-label="涉及节点">
          <span className="meta trace-nodes-label"><IconServer size={13} /> 涉及节点（{waterfall.nodes_involved.length}）：</span>
          <Button className="trace-node-pill" aria-pressed={selectedNodeFilter === ""}
            onClick={() => setSelectedNodeFilter("")}>
            全部节点 ({waterfall.spans.length})
          </Button>
          {waterfall.nodes_involved.map(nodeId => {
            const count = waterfall.spans.filter(s => s.node_id === nodeId).length;
            return <Button key={nodeId} className="trace-node-pill"
              aria-pressed={selectedNodeFilter === nodeId}
              onClick={() => setSelectedNodeFilter(current => current === nodeId ? "" : nodeId)}>
              {nodeHint(nodeId)} · {nodeId} ({count})
            </Button>;
          })}
          {waterfall.issue_id && (onJumpToIssue ? (
            <Button className="subtle-outline" style={{ marginLeft: "auto" }} onClick={() => onJumpToIssue(waterfall.issue_id!)}>
              <IconGitBranch size={14} />关联卡片：{waterfall.issue_id}
            </Button>
          ) : <Badge>卡片：{waterfall.issue_id}</Badge>)}
        </div>
      </div>

      {!visibleSpans.length ? <div className="wb-empty">
        <p className="meta">当前筛选条件下暂无 Span 记录。</p>
      </div> : <div className="trace-waterfall" role="region" aria-label="Span 时间轴瀑布流">
        <div className="trace-ruler">
          <span>Span / 节点 / 引擎 / 状态</span>
          <div className="trace-ruler-ticks" aria-hidden="true">
            <span>0 ms</span>
            <span>{Math.round(totalRange * 0.25)} ms</span>
            <span>{Math.round(totalRange * 0.5)} ms</span>
            <span>{Math.round(totalRange * 0.75)} ms</span>
            <span>{Math.round(totalRange)} ms</span>
          </div>
        </div>

        {visibleSpans.map(({ span, depth }) => {
          const leftRaw = ((span.started_at_ms - baseStart) / totalRange) * 100;
          const leftPct = Math.min(100, Math.max(0, leftRaw));
          const spanMs = Math.max(0, span.ended_at_ms - span.started_at_ms) || Math.max(0, span.duration_ms);
          const rawWidthPct = (spanMs / totalRange) * 100;
          const widthPct = Math.min(100 - leftPct, Math.max(rawWidthPct, 1.5));
          const expanded = !!expandedSpans[span.span_id];
          const failed = isFailedStatus(span.status);
          const succeeded = !failed && isSuccessStatus(span.status);
          const statusClass = failed ? "badge badge-danger" : succeeded ? "badge badge-success" : "badge badge-accent";

          return <div className="trace-row-group" key={span.span_id}>
            <div className="trace-row" data-expanded={expanded} data-node-id={span.node_id}>
              <div className="trace-meta" style={{ paddingLeft: `${depth * 14}px` }}>
                <div className="trace-meta-head">
                  <Button className="trace-toggle" aria-expanded={expanded}
                    onClick={() => toggleSpan(span.span_id)}>
                    {expanded ? <IconChevronDown size={13} /> : <IconChevronRight size={13} />}
                    <span>{span.label}</span>
                  </Button>
                </div>
                <div className="trace-badges">
                  <Badge>{SPAN_KIND_LABELS[span.kind]}</Badge>
                  <span className="badge badge-accent" title={span.node_id}>{nodeLabel(span.node_id)}</span>
                  {span.adapter && <Badge><IconCpu size={11} /> {adapterDisplayName(span.adapter)}</Badge>}
                  <span className={statusClass}>{span.status}</span>
                  <span className="meta tabular">{formatDurationMs(span.duration_ms)}</span>
                </div>
              </div>

              <div className="trace-track" aria-label={`${span.label} 时间条`}>
                <div
                  className="trace-bar"
                  data-span-id={span.span_id}
                  data-kind={span.kind}
                  data-failed={failed}
                  data-left-pct={leftPct.toFixed(2)}
                  data-width-pct={widthPct.toFixed(2)}
                  style={{ left: `${leftPct.toFixed(2)}%`, width: `${widthPct.toFixed(2)}%` }}
                  title={`${span.label} · ${nodeLabel(span.node_id)} · ${span.duration_ms} ms`}
                />
                <span className="trace-bar-label tabular">{span.duration_ms} ms</span>
              </div>
            </div>

            {expanded && <div className="trace-detail" role="region" aria-label={`Span 详情 ${span.span_id}`}>
              <div className="trace-detail-grid tabular">
                <div><span className="meta">Span ID:</span> {span.span_id}</div>
                <div><span className="meta">Parent:</span> {span.parent_span_id ?? "root"}</div>
                <div><span className="meta">节点:</span> {nodeHint(span.node_id)} ({span.node_id})</div>
                <div><span className="meta">类型:</span> {span.kind}</div>
                <div><span className="meta">引擎:</span> {span.adapter ? adapterDisplayName(span.adapter) : "无"}</div>
                <div><span className="meta">状态:</span> {span.status}</div>
                <div><span className="meta">相对偏移:</span> +{Math.max(0, span.started_at_ms - baseStart)} ms</div>
                <div><span className="meta">耗时:</span> {span.duration_ms} ms ({span.started_at_ms} ~ {span.ended_at_ms})</div>
              </div>
              {span.detail ? <pre aria-label="Span 附加详情">{span.detail}</pre> : <p className="meta">无附加详情</p>}
            </div>}
          </div>;
        })}
      </div>}
    </>}
  </section>;
}

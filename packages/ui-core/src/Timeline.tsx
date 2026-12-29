import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { JsonValue, ThreadEvent, TurnContinuationRecord } from "@hitch/protocol";
import {
  IconAlertTriangle,
  IconCheck,
  IconCheckCircle,
  IconChevronRight,
  IconClose,
  IconCopy,
  IconFileCode,
  IconHandoff,
  IconRefresh,
  IconRollback,
  IconTrace,
} from "./icons";
import { Button, Dialog } from "./primitives";
import { MarkdownContent } from "./MarkdownContent";

export function isRollback({ event_kind, payload }: ThreadEvent) {
  return (
    event_kind === "rolled_back" ||
    (payload !== null && typeof payload === "object" && !Array.isArray(payload) && payload.kind === "rolled_back")
  );
}

export function projectVisibleEvents(events: readonly ThreadEvent[]) {
  const visible: ThreadEvent[] = [];
  for (const event of events.toSorted((a, b) => a.seq - b.seq)) {
    if (isRollback(event)) {
      const { payload } = event;
      const before =
        payload && typeof payload === "object" && !Array.isArray(payload) ? payload.seq_before_turn : undefined;
      if (typeof before === "number" && Number.isSafeInteger(before) && before >= 0) {
        while (visible.length && visible.at(-1)!.seq > before) visible.pop();
      } else if (before === undefined) {
        // Legacy markers only identified the first turn to remove.
        const start = visible.findIndex(item => item.turn_id === event.turn_id && !isRollback(item));
        if (start >= 0) visible.length = start;
      }
      visible.push(event.event_kind === "rolled_back" ? event : { ...event, event_kind: "rolled_back" });
      continue;
    }
    visible.push(event);
  }
  return visible;
}

// Bot DMs are persisted before wakeup. Only a subsequent turn_started starts a wait.
export function isBotDirectMessage({ event_kind, payload }: ThreadEvent): boolean {
  return event_kind === "user_message" && !!payload && typeof payload === "object"
    && !Array.isArray(payload) && payload.channel === "bot_dm";
}

export function eventText(event: ThreadEvent) {
  const { payload } = event;
  if (typeof payload === "string") return payload;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    if (isBotDirectMessage(event)) return `Bot · ${payload.sender_id}\n${payload.text}`;
    const text = payload.text ?? payload.delta ?? payload.message ?? payload.error;
    if (typeof text === "string") return text;
  }
  return JSON.stringify(payload);
}

type ActivityItem =
  | { kind: "thought"; key: number; text: string }
  | { kind: "tool_call" | "tool_result"; key: number; text: string; payload: JsonValue }
  | { kind: "permission"; key: number; text: string }
  | { kind: "permission_resolved"; key: number; decision: string; reason: string | null };

type RenderBlock =
  | { kind: "user"; key: number; text: string }
  | { kind: "assistant"; key: number; text: string }
  | { kind: "activity"; groupId: string; items: ActivityItem[]; thoughtCount: number; toolCount: number }
  | { kind: "failed"; key: number; event: ThreadEvent; text: string }
  | { kind: "cancelled"; key: number };

const ACTIVITY_EVENT_KINDS = new Set<ThreadEvent["event_kind"]>([
  "thought_delta",
  "tool_call",
  "tool_result",
  "permission_requested",
  "permission_resolved",
]);

function formatPermissionDecision(decision: string): { label: string; tone: "success" | "danger" | "neutral" } {
  switch (decision) {
    case "allow_once":
      return { label: "已允许（本次）", tone: "success" };
    case "allow_always":
      return { label: "已允许（始终）", tone: "success" };
    case "reject_once":
      return { label: "已拒绝（本次）", tone: "danger" };
    case "reject_always":
      return { label: "已拒绝（始终）", tone: "danger" };
    case "cancel_turn":
    case "cancelled":
      return { label: "已取消", tone: "neutral" };
    default:
      return { label: decision || "已处理", tone: "neutral" };
  }
}

function parsePermissionResolvedPayload(payload: JsonValue): { decision: string; reason: string | null } {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const decision = typeof payload.decision === "string" ? payload.decision : "";
    const reason = typeof payload.reason === "string" && payload.reason.trim() ? payload.reason.trim() : null;
    return { decision, reason };
  }
  return { decision: typeof payload === "string" ? payload : "", reason: null };
}

function buildTurnBlocks(turnId: string, events: readonly ThreadEvent[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  const hasAssistantDelta = events.some(e => e.event_kind === "assistant_delta");

  for (const event of events) {
    const text = eventText(event);
    if (ACTIVITY_EVENT_KINDS.has(event.event_kind)) {
      let last = blocks.at(-1);
      if (!last || last.kind !== "activity") {
        const groupId = `${turnId}:${event.item_id ?? event.seq}`;
        last = { kind: "activity", groupId, items: [], thoughtCount: 0, toolCount: 0 };
        blocks.push(last);
      }
      if (event.event_kind === "thought_delta") {
        const prevItem = last.items.at(-1);
        if (prevItem && prevItem.kind === "thought") {
          prevItem.text += text;
        } else {
          last.items.push({ kind: "thought", key: event.seq, text });
          last.thoughtCount += 1;
        }
      } else if (event.event_kind === "tool_call" || event.event_kind === "tool_result") {
        last.items.push({ kind: event.event_kind, key: event.seq, text, payload: event.payload });
        last.toolCount += 1;
      } else if (event.event_kind === "permission_requested") {
        last.items.push({ kind: "permission", key: event.seq, text });
        last.toolCount += 1;
      } else if (event.event_kind === "permission_resolved") {
        const { decision, reason } = parsePermissionResolvedPayload(event.payload);
        last.items.push({ kind: "permission_resolved", key: event.seq, decision, reason });
      }
      continue;
    }

    switch (event.event_kind) {
      case "user_message":
        blocks.push({ kind: "user", key: event.seq, text });
        break;
      case "assistant_delta": {
        const prev = blocks.at(-1);
        if (prev && prev.kind === "assistant") prev.text += text;
        else blocks.push({ kind: "assistant", key: event.seq, text });
        break;
      }
      case "turn_completed": {
        const p = event.payload;
        if (!hasAssistantDelta && p && typeof p === "object" && !Array.isArray(p) && typeof p.final_text === "string") {
          blocks.push({ kind: "assistant", key: event.seq, text: p.final_text });
        }
        break;
      }
      case "turn_failed":
        blocks.push({ kind: "failed", key: event.seq, event, text });
        break;
      case "turn_cancelled":
        blocks.push({ kind: "cancelled", key: event.seq });
        break;
    }
  }

  return blocks;
}

function collectPathsFromObject(obj: Record<string, JsonValue | undefined>, out: Set<string>) {
  const singleKeys = ["path", "file_path", "filePath", "target_file", "new_path"];
  for (const key of singleKeys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed && !trimmed.includes("\n") && trimmed.length <= 240) out.add(trimmed);
    }
  }
  const arrayKeys = ["files", "edited_files", "touched_files", "paths"];
  for (const key of arrayKeys) {
    const val = obj[key];
    if (Array.isArray(val)) {
      for (const entry of val) {
        if (typeof entry === "string") {
          const trimmed = entry.trim();
          if (trimmed && !trimmed.includes("\n") && trimmed.length <= 240) out.add(trimmed);
        }
      }
    }
  }
}

export function extractTouchedFiles(events: readonly ThreadEvent[]): string[] {
  const paths = new Set<string>();
  for (const event of events) {
    if (event.event_kind !== "tool_call" && event.event_kind !== "tool_result") continue;
    const p = event.payload;
    if (!p || typeof p !== "object" || Array.isArray(p)) continue;
    collectPathsFromObject(p, paths);
    for (const nestedKey of ["arguments", "input", "params", "result"]) {
      const nested = p[nestedKey];
      if (nested && typeof nested === "object" && !Array.isArray(nested)) {
        collectPathsFromObject(nested, paths);
      }
    }
  }
  return Array.from(paths);
}

function activitySummaryLabel(block: Extract<RenderBlock, { kind: "activity" }>, live: boolean): string {
  const { thoughtCount, toolCount } = block;
  if (live) {
    if (thoughtCount > 0 && toolCount > 0) return `正在思考并执行 · ${toolCount} 项操作`;
    if (toolCount > 0) return `正在执行 ${toolCount} 项操作…`;
    return "正在思考…";
  }
  if (thoughtCount > 0 && toolCount > 0) return `已思考并执行 ${toolCount} 项操作`;
  if (toolCount > 0) return `已执行 ${toolCount} 项操作`;
  if (thoughtCount === 0 && block.items.some(item => item.kind === "permission_resolved")) {
    return "已记录审批决议";
  }
  return "已思考";
}

function extractTurnMarkdown(events: readonly ThreadEvent[]): string {
  const assistantParts: string[] = [];
  for (const event of events) {
    if (event.event_kind === "assistant_delta") {
      assistantParts.push(eventText(event));
    } else if (event.event_kind === "turn_completed") {
      const p = event.payload;
      if (!assistantParts.length && p && typeof p === "object" && !Array.isArray(p) && typeof p.final_text === "string") {
        assistantParts.push(p.final_text);
      }
    }
  }
  if (assistantParts.length) return assistantParts.join("");
  const userParts = events.filter(e => e.event_kind === "user_message").map(eventText);
  return userParts.join("\n\n");
}

function turnPromptPreview(events: readonly ThreadEvent[], index: number): string {
  const user = events.find(e => e.event_kind === "user_message");
  if (user) {
    const text = eventText(user).replace(/\s+/g, " ").trim();
    if (text) return text.length > 64 ? text.slice(0, 64) + "…" : text;
  }
  const assistant = events.find(e => e.event_kind === "assistant_delta" || e.event_kind === "turn_completed");
  if (assistant) {
    const text = eventText(assistant).replace(/\s+/g, " ").trim();
    if (text) return text.length > 64 ? text.slice(0, 64) + "…" : text;
  }
  return `第 ${index + 1} 轮`;
}

function isTurnLive(events: readonly ThreadEvent[]): boolean {
  const last = events.at(-1);
  if (!last || isBotDirectMessage(last)) return false;
  return !["turn_completed", "turn_failed", "turn_cancelled", "rolled_back"].includes(last.event_kind);
}

function turnHasCheckpoint(events: readonly ThreadEvent[]): boolean {
  return events.some(
    event =>
      event.event_kind === "turn_started" &&
      event.payload !== null &&
      typeof event.payload === "object" &&
      !Array.isArray(event.payload) &&
      event.payload.has_checkpoint === true,
  );
}

export type ProjectedTurn = {
  id: string;
  events: ThreadEvent[];
  blocks: RenderBlock[];
  touchedFiles: string[];
  markdown: string;
  preview: string;
  live: boolean;
  hasCheckpoint: boolean;
  createdAtMs: number;
  lastActivityIdx: number;
};

export type TimelineProjectionState = {
  sourceEvents: readonly ThreadEvent[];
  sourceLength: number;
  threadId: string | null;
  lastSourceSeq: number;
  sourceWasOutOfOrder: boolean;
  visible: ThreadEvent[];
  turns: ProjectedTurn[];
  turnIndexById: Map<string, number>;
  approxTokens: number | null;
};

function buildProjectedTurn(
  id: string,
  items: ThreadEvent[],
  turnIndex: number,
  isLast: boolean,
): ProjectedTurn {
  const blocks = buildTurnBlocks(id, items);
  const touchedFiles = extractTouchedFiles(items);
  const markdown = extractTurnMarkdown(items);
  const preview = turnPromptPreview(items, turnIndex);
  const live = isLast && isTurnLive(items);
  const hasCheckpoint = turnHasCheckpoint(items);
  const lastActivityIdx = blocks.reduce((acc, b, idx) => (b.kind === "activity" ? idx : acc), -1);
  return {
    id,
    events: items,
    blocks,
    touchedFiles,
    markdown,
    preview,
    live,
    hasCheckpoint,
    createdAtMs: items[0]!.created_at_ms,
    lastActivityIdx,
  };
}

function projectTimelineFull(events: readonly ThreadEvent[]): TimelineProjectionState {
  const visible = projectVisibleEvents(events);
  const map = new Map<string, ThreadEvent[]>();
  for (const event of visible) {
    if (event.event_kind === "model_changed" || event.event_kind === "rolled_back") continue;
    const items = map.get(event.turn_id) ?? [];
    items.push(event);
    map.set(event.turn_id, items);
  }
  const entries = Array.from(map.entries());
  const turns: ProjectedTurn[] = [];
  const turnIndexById = new Map<string, number>();
  for (let i = 0; i < entries.length; i += 1) {
    const [turnId, items] = entries[i]!;
    turnIndexById.set(turnId, i);
    turns.push(buildProjectedTurn(turnId, items, i, i === entries.length - 1));
  }
  let lastSourceSeq = -1;
  let sourceWasOutOfOrder = false;
  let prevSeq = -1;
  for (let i = 0; i < events.length; i += 1) {
    const seq = events[i]!.seq;
    if (i > 0 && seq <= prevSeq) {
      sourceWasOutOfOrder = true;
    }
    prevSeq = seq;
    if (i === 0 || seq > lastSourceSeq) {
      lastSourceSeq = seq;
    }
  }
  const threadId = events.length > 0 ? events[0]!.thread_id : null;
  return {
    sourceEvents: events,
    sourceLength: events.length,
    threadId,
    lastSourceSeq,
    sourceWasOutOfOrder,
    visible,
    turns,
    turnIndexById,
    approxTokens: extractLatestTokenCount(visible),
  };
}

export function projectTimelineIncremental(
  prev: TimelineProjectionState | null,
  events: readonly ThreadEvent[],
): TimelineProjectionState {
  if (!prev) return projectTimelineFull(events);
  if (events === prev.sourceEvents) return prev;
  if (events.length === 0 && prev.sourceLength === 0) return prev;
  if (events.length <= prev.sourceLength) return projectTimelineFull(events);

  if (prev.sourceLength > 0) {
    const mid = prev.sourceLength >> 1;
    if (
      events[0] !== prev.sourceEvents[0] ||
      events[mid] !== prev.sourceEvents[mid] ||
      events[prev.sourceLength - 1] !== prev.sourceEvents[prev.sourceLength - 1]
    ) {
      return projectTimelineFull(events);
    }
  }

  let expectedThreadId = prev.threadId;
  let expectedLastSeq = prev.lastSourceSeq;
  const lastExistingTurnId = prev.turns.at(-1)?.id ?? null;
  const delta: ThreadEvent[] = [];

  for (let i = prev.sourceLength; i < events.length; i += 1) {
    const ev = events[i]!;
    if (expectedThreadId === null) {
      expectedThreadId = ev.thread_id;
    } else if (ev.thread_id !== expectedThreadId) {
      return projectTimelineFull(events);
    }
    if (isRollback(ev)) {
      return projectTimelineFull(events);
    }
    if (ev.seq <= expectedLastSeq) {
      return projectTimelineFull(events);
    }
    expectedLastSeq = ev.seq;

    if (ev.event_kind !== "model_changed") {
      if (prev.turnIndexById.has(ev.turn_id) && ev.turn_id !== lastExistingTurnId) {
        return projectTimelineFull(events);
      }
    }
    delta.push(ev);
  }

  const visible = prev.visible.concat(delta);
  const nextTurns = prev.turns.slice();
  const nextTurnIndexById = new Map(prev.turnIndexById);

  // Group appended turn-bearing events by turn_id in sequential order.
  const appendedTurnOrder: string[] = [];
  const appendedByTurn = new Map<string, ThreadEvent[]>();
  for (const ev of delta) {
    if (ev.event_kind === "model_changed") continue;
    let bucket = appendedByTurn.get(ev.turn_id);
    if (!bucket) {
      bucket = [];
      appendedByTurn.set(ev.turn_id, bucket);
      appendedTurnOrder.push(ev.turn_id);
    }
    bucket.push(ev);
  }

  // Ensure an appended batch does not interleave back into a turn opened earlier in the same batch.
  let seenLastTurn = false;
  for (let idx = 0; idx < appendedTurnOrder.length; idx += 1) {
    const turnId = appendedTurnOrder[idx]!;
    const added = appendedByTurn.get(turnId)!;
    const isLastTurnInBatch = idx === appendedTurnOrder.length - 1;
    const existingIdx = nextTurnIndexById.get(turnId);

    if (existingIdx !== undefined) {
      if (existingIdx !== nextTurns.length - 1 || seenLastTurn) {
        return projectTimelineFull(events);
      }
      seenLastTurn = true;
      const prevTurn = nextTurns[existingIdx]!;
      const mergedEvents = prevTurn.events.concat(added);
      nextTurns[existingIdx] = buildProjectedTurn(turnId, mergedEvents, existingIdx, isLastTurnInBatch);
    } else {
      if (nextTurns.length > 0) {
        const prevLastIdx = nextTurns.length - 1;
        const prevLast = nextTurns[prevLastIdx]!;
        if (prevLast.live) {
          nextTurns[prevLastIdx] = { ...prevLast, live: false };
        }
      }
      const newIdx = nextTurns.length;
      nextTurnIndexById.set(turnId, newIdx);
      nextTurns.push(buildProjectedTurn(turnId, added, newIdx, isLastTurnInBatch));
    }
  }

  const deltaTokens = extractLatestTokenCount(delta);
  return {
    sourceEvents: events,
    sourceLength: events.length,
    threadId: expectedThreadId,
    lastSourceSeq: expectedLastSeq,
    sourceWasOutOfOrder: prev.sourceWasOutOfOrder,
    visible,
    turns: nextTurns,
    turnIndexById: nextTurnIndexById,
    approxTokens: deltaTokens !== null ? deltaTokens : prev.approxTokens,
  };
}

export const SILENT_THINKING_THRESHOLD_SEC = 10;

export function formatSilentDuration(elapsedSec: number): string {
  const safe = Math.max(0, Math.floor(elapsedSec));
  if (safe < 60) return `${safe}s`;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function formatApproxTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `~${(Math.round((tokens / 1_000_000) * 10) / 10).toFixed(1)}M tokens`;
  if (tokens >= 1_000) return `~${(Math.round((tokens / 1_000) * 10) / 10).toFixed(1)}K tokens`;
  return `~${Math.round(tokens)} tokens`;
}

function positiveFinite(value: JsonValue | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function readUsageTokens(obj: Record<string, JsonValue | undefined>): number | null {
  const direct =
    positiveFinite(obj.context_tokens) ??
    positiveFinite(obj.estimated_tokens) ??
    positiveFinite(obj.total_tokens) ??
    positiveFinite(obj.totalTokens) ??
    positiveFinite(obj.total);
  if (direct !== null) return direct;
  const input =
    positiveFinite(obj.input_tokens) ??
    positiveFinite(obj.inputTokens) ??
    positiveFinite(obj.input) ??
    0;
  const output =
    positiveFinite(obj.output_tokens) ??
    positiveFinite(obj.outputTokens) ??
    positiveFinite(obj.output) ??
    0;
  const sum = input + output;
  return sum > 0 ? sum : null;
}

export function extractLatestTokenCount(
  events: readonly ThreadEvent[],
  explicitTokens?: number | null,
): number | null {
  if (typeof explicitTokens === "number" && Number.isFinite(explicitTokens) && explicitTokens > 0) {
    return explicitTokens;
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const payload = events[i]!.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
    const usage = payload.usage;
    if (usage && typeof usage === "object" && !Array.isArray(usage)) {
      const fromUsage = readUsageTokens(usage);
      if (fromUsage !== null) return fromUsage;
    }
    const fromTop = readUsageTokens(payload);
    if (fromTop !== null) return fromTop;
  }
  return null;
}

export type TurnWaitState = {
  startedAtMs: number;
  source?: "local" | "provisional" | "server";
  provisional?: boolean;
  pendingLocal?: boolean;
  turnSeqWatermark?: number;
  activeTurnId?: string;
  activeTurnStartSeq?: number;
};

export type OptimisticTimelineMessage = {
  id: string;
  text: string;
  createdAtMs: number;
  turnId?: string;
};

export function isDiagnosticStderrToolResult(event: Pick<ThreadEvent, "event_kind" | "payload">): boolean {
  if (event.event_kind !== "tool_result") return false;
  const payload = event.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const keys = Object.keys(payload);
  if (keys.length === 0) return false;
  return typeof payload.stderr === "string" && keys.every(key => key === "stderr");
}

export function isMeaningfulTurnOutputEvent(event: Pick<ThreadEvent, "event_kind" | "payload">): boolean {
  if (
    event.event_kind === "assistant_delta" ||
    event.event_kind === "thought_delta" ||
    event.event_kind === "tool_call"
  ) {
    return true;
  }
  if (event.event_kind === "tool_result") {
    return !isDiagnosticStderrToolResult(event);
  }
  return false;
}

export function isTerminalTurnEvent(event: Pick<ThreadEvent, "event_kind" | "payload">): boolean {
  return (
    event.event_kind === "turn_completed" ||
    event.event_kind === "turn_cancelled" ||
    event.event_kind === "turn_failed" ||
    isRollback(event as ThreadEvent)
  );
}

function hasTurnStartedOutput(events: readonly ThreadEvent[]): boolean {
  return events.some(isMeaningfulTurnOutputEvent);
}

export type TurnContinuationBannerProps = {
  record?: TurnContinuationRecord;
  busy?: boolean;
  onCancel?: () => void;
};

export function TurnContinuationBanner({ record, busy = false, onCancel }: TurnContinuationBannerProps) {
  if (!record || record.status === "cancelled") return null;

  if (record.status === "pending") {
    return (
      <div className="continuation-banner is-pending" role="status" aria-live="polite">
        <IconRefresh size={14} />
        <span className="continuation-banner-text">检测到上次重启中断，将自动续推一次（continue）</span>
        {onCancel && (
          <Button
            className="subtle-outline continuation-cancel-btn"
            disabled={busy}
            onClick={onCancel}
          >
            <IconClose size={13} />
            <span>取消续推</span>
          </Button>
        )}
      </div>
    );
  }

  if (record.status === "dispatched") {
    return (
      <div className="continuation-banner is-dispatched" role="status" aria-live="polite">
        <IconCheckCircle size={14} />
        <span className="continuation-banner-text">已自动续推中断轮次（最多 1 次）</span>
      </div>
    );
  }

  return (
    <div className="continuation-banner is-exhausted" role="status" aria-live="polite">
      <IconAlertTriangle size={14} />
      <span className="continuation-banner-text">自动续推再次中断，已停止自动重试，请手动确认后继续</span>
    </div>
  );
}

type TimelineTurnRowProps = {
  turn: ProjectedTurn;
  turnIndex: number;
  busy: boolean;
  copied: boolean;
  canInspectTrace: boolean;
  canHandoff: boolean;
  inlineOptimisticText?: string;
  onCopy: (turnId: string, markdown: string) => void;
  onRequestRollback: (turnId: string) => void;
  onOpenDiff: (path?: string) => void;
  onHandoff: () => void;
  onInspectTrace: (turnId: string) => void;
  registerTurnNode: (turnId: string, el: HTMLElement | null) => void;
  onRenderForTest?: (turnId: string) => void;
  onMarkdownParseForTest?: (turnId?: string) => void;
};

const TimelineTurnRow = memo(function TimelineTurnRow({
  turn,
  turnIndex,
  busy,
  copied,
  canInspectTrace,
  canHandoff,
  inlineOptimisticText,
  onCopy,
  onRequestRollback,
  onOpenDiff,
  onHandoff,
  onInspectTrace,
  registerTurnNode,
  onRenderForTest,
  onMarkdownParseForTest,
}: TimelineTurnRowProps) {
  onRenderForTest?.(turn.id);
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const date = new Date(turn.createdAtMs);
  const { id, blocks, touchedFiles, live, lastActivityIdx, markdown } = turn;
  const hasCopyable = markdown.length > 0;
  const hasUserBlock = blocks.some(b => b.kind === "user");

  function toggleGroup(groupId: string) {
    setExpandedGroups(current => ({ ...current, [groupId]: !current[groupId] }));
  }

  return (
    <article
      className="turn"
      data-turn-id={id}
      ref={el => registerTurnNode(id, el)}
    >
      <div className="turn-meta">
        <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
        <span className="tabular">#{turnIndex + 1}</span>
      </div>

      {inlineOptimisticText && !hasUserBlock && (
        <p className="message user optimistic">{inlineOptimisticText}</p>
      )}

      {blocks.map((block, blockIdx) => {
        if (block.kind === "user") {
          return (
            <p key={block.key} className="message user">
              {block.text}
            </p>
          );
        }
        if (block.kind === "assistant") {
          return (
            <MarkdownContent
              key={block.key}
              content={block.text}
              className="message"
              streaming={live && blockIdx === blocks.length - 1}
              __onParseForTest={onMarkdownParseForTest}
              __parseKeyForTest={id}
            />
          );
        }
        if (block.kind === "activity") {
          const isOpen = Boolean(expandedGroups[block.groupId]);
          const groupLive = live && blockIdx === lastActivityIdx;
          return (
            <details
              key={block.groupId}
              className={"activity-group" + (groupLive ? " is-live" : "")}
              open={isOpen}
            >
              <summary
                className="activity-summary"
                onClick={e => {
                  e.preventDefault();
                  toggleGroup(block.groupId);
                }}
              >
                <IconChevronRight className="activity-chevron" size={14} />
                {groupLive && <span className="status-dot running" aria-hidden="true" />}
                <span className="activity-count">{activitySummaryLabel(block, groupLive)}</span>
              </summary>
              <div className="activity-body">
                {block.items.map(item => {
                  if (item.kind === "thought") {
                    return (
                      <p key={item.key} className="activity-thought">
                        {item.text}
                      </p>
                    );
                  }
                  if (item.kind === "permission") {
                    return (
                      <p key={item.key} className="meta">
                        请求权限 · {item.text}
                      </p>
                    );
                  }
                  if (item.kind === "permission_resolved") {
                    const meta = formatPermissionDecision(item.decision);
                    return (
                      <div key={item.key} className="activity-permission-resolved">
                        <span
                          className={
                            "badge " +
                            (meta.tone === "success"
                              ? "badge-success"
                              : meta.tone === "danger"
                                ? "badge-danger"
                                : "")
                          }
                        >
                          {meta.label}
                        </span>
                        {item.reason && (
                          <span className="activity-permission-reason">理由：{item.reason}</span>
                        )}
                      </div>
                    );
                  }
                  return (
                    <div key={item.key} className="tool-entry">
                      <div className="tool-entry-head">
                        <span>
                          {item.kind === "tool_call" ? "工具调用" : "工具结果"} · {item.text.slice(0, 72)}
                        </span>
                      </div>
                      <pre>{JSON.stringify(item.payload, null, 2)}</pre>
                    </div>
                  );
                })}
              </div>
            </details>
          );
        }
        if (block.kind === "failed") {
          const p = block.event.payload;
          if (p && typeof p === "object" && !Array.isArray(p) && p.stop_reason === "quota_exhausted") {
            return (
              <p role="alert" key={block.key}>
                配额已耗尽 · {String(p.reason)}
              </p>
            );
          }
          return (
            <p role="alert" key={block.key}>
              执行失败 · {block.text}
            </p>
          );
        }
        return (
          <p className="meta" key={block.key}>
            本轮已中止
          </p>
        );
      })}

      {touchedFiles.length > 0 && (
        <div className="edited-files-bar" aria-label="本轮触达文件">
          <span className="edited-files-label">
            <IconFileCode size={13} />
            已触达文件
          </span>
          {touchedFiles.map(filePath => (
            <Button
              key={filePath}
              className="edited-file-pill"
              onClick={() => onOpenDiff(filePath)}
            >
              <IconFileCode size={12} />
              <span>{filePath}</span>
            </Button>
          ))}
        </div>
      )}

      <div className="turn-actions" role="toolbar" aria-label={`第 ${turnIndex + 1} 轮操作`}>
        {hasCopyable && (
          <Button onClick={() => onCopy(id, markdown)}>
            {copied ? <IconCheck size={13.5} /> : <IconCopy size={13.5} />}
            {copied ? "已复制" : "复制"}
          </Button>
        )}
        {turn.hasCheckpoint && (
          <Button disabled={busy} onClick={() => onRequestRollback(id)}>
            <IconRollback size={13.5} /> 回滚到此轮前
          </Button>
        )}
        {canInspectTrace && (
          <Button disabled={busy} onClick={() => onInspectTrace(id)}>
            <IconTrace size={13.5} /> 查看 Trace
          </Button>
        )}
        {canHandoff && (
          <Button disabled={busy} aria-label="从此处换引擎接力" onClick={onHandoff}>
            <IconHandoff size={13.5} /> 接力
          </Button>
        )}
      </div>
    </article>
  );
});

export type TimelineProps = {
  events: ThreadEvent[];
  onRollback: (turnId: string) => void;
  busy: boolean;
  onOpenDiff?: (path?: string) => void;
  onHandoff?: () => void;
  onInspectTrace?: (turnId: string) => void;
  continuation?: TurnContinuationRecord;
  onCancelContinuation?: () => void;
  continuationBusy?: boolean;
  turnStartedAtMs?: number | null;
  turnWaitState?: TurnWaitState | null;
  estimatedContextTokens?: number | null;
  optimisticMessages?: readonly OptimisticTimelineMessage[];
  /** @internal Test-only hook for asserting closed history turn memoization. */
  __onTurnRenderForTest?: (turnId: string) => void;
  /** @internal Test-only hook for asserting closed history turn Markdown parse memoization. */
  __onMarkdownParseForTest?: (turnId: string) => void;
};

export function Timeline({
  events,
  onRollback,
  busy,
  onOpenDiff,
  onHandoff,
  onInspectTrace,
  continuation,
  onCancelContinuation,
  continuationBusy = false,
  turnStartedAtMs,
  turnWaitState,
  estimatedContextTokens,
  optimisticMessages,
  __onTurnRenderForTest,
  __onMarkdownParseForTest,
}: TimelineProps) {
  const [selected, setSelected] = useState<string>();
  const [copiedTurnId, setCopiedTurnId] = useState<string>("");
  const [activeTurnId, setActiveTurnId] = useState<string>("");
  const [hoveredTurnId, setHoveredTurnId] = useState<string>("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const turnRefs = useRef(new Map<string, HTMLElement>());
  const observerRef = useRef<IntersectionObserver | null>(null);
  const observedElementsRef = useRef(new Map<string, HTMLElement>());
  const projectionRef = useRef<TimelineProjectionState | null>(null);

  const onOpenDiffRef = useRef(onOpenDiff);
  onOpenDiffRef.current = onOpenDiff;
  const onHandoffRef = useRef(onHandoff);
  onHandoffRef.current = onHandoff;
  const onInspectTraceRef = useRef(onInspectTrace);
  onInspectTraceRef.current = onInspectTrace;
  const onTurnRenderForTestRef = useRef(__onTurnRenderForTest);
  onTurnRenderForTestRef.current = __onTurnRenderForTest;
  const onMarkdownParseForTestRef = useRef(__onMarkdownParseForTest);
  onMarkdownParseForTestRef.current = __onMarkdownParseForTest;

  const projection = useMemo(() => {
    const next = projectTimelineIncremental(projectionRef.current, events);
    projectionRef.current = next;
    return next;
  }, [events]);

  const { visible, turns, turnIndexById } = projection;

  const effectiveTurnStartedAtMs = turnWaitState?.startedAtMs ?? turnStartedAtMs ?? null;

  const isSilentWaiting = useMemo(() => {
    if (typeof effectiveTurnStartedAtMs !== "number" || !Number.isFinite(effectiveTurnStartedAtMs)) return false;
    const lastTurnEvents = turns.at(-1)?.events;
    if (!lastTurnEvents || lastTurnEvents.length === 0) return true;

    if (turnWaitState?.pendingLocal) {
      const watermark = turnWaitState.turnSeqWatermark;
      const afterWatermark =
        typeof watermark === "number"
          ? visible.filter(e => e.seq > watermark && e.event_kind !== "model_changed" && e.event_kind !== "rolled_back")
          : [];
      if (afterWatermark.length === 0) return true;
      const lastNewEvent = afterWatermark.at(-1)!;
      if (isTerminalTurnEvent(lastNewEvent)) return false;
      return !hasTurnStartedOutput(afterWatermark);
    }

    if (turnWaitState?.activeTurnId) {
      const targetIdx = turnIndexById.get(turnWaitState.activeTurnId);
      const targetTurn = targetIdx !== undefined ? turns[targetIdx]?.events : undefined;
      if (!targetTurn || targetTurn.length === 0) return true;
      if (!isTurnLive(targetTurn)) return false;
      return !hasTurnStartedOutput(targetTurn);
    }

    if (turnWaitState?.provisional) {
      if (isTurnLive(lastTurnEvents)) {
        return !hasTurnStartedOutput(lastTurnEvents);
      }
      return true;
    }

    if (isTurnLive(lastTurnEvents)) {
      return !hasTurnStartedOutput(lastTurnEvents);
    }
    return false;
  }, [effectiveTurnStartedAtMs, turnWaitState, turns, turnIndexById, visible]);

  useEffect(() => {
    if (!isSilentWaiting) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isSilentWaiting, effectiveTurnStartedAtMs]);

  const approxTokens = useMemo(() => {
    if (typeof estimatedContextTokens === "number" && Number.isFinite(estimatedContextTokens) && estimatedContextTokens > 0) {
      return estimatedContextTokens;
    }
    return projection.approxTokens;
  }, [projection.approxTokens, estimatedContextTokens]);

  const silentElapsedSec =
    isSilentWaiting && typeof effectiveTurnStartedAtMs === "number"
      ? Math.max(0, Math.floor((Math.max(nowMs, Date.now()) - effectiveTurnStartedAtMs) / 1000))
      : 0;

  useEffect(() => {
    if (!turns.length) {
      setActiveTurnId("");
      return;
    }
    if (!activeTurnId || !turnIndexById.has(activeTurnId)) {
      setActiveTurnId(turns[turns.length - 1]!.id);
    }
  }, [turns, turnIndexById, activeTurnId]);

  // Incrementally maintain IntersectionObserver by turn ID: never disconnect/reconstruct on active-turn deltas.
  useEffect(() => {
    if (turns.length < 2 || typeof IntersectionObserver === "undefined") {
      if (observerRef.current) {
        observerRef.current.disconnect();
        observerRef.current = null;
        observedElementsRef.current.clear();
      }
      return;
    }

    let observer = observerRef.current;
    if (!observer) {
      observer = new IntersectionObserver(
        entries => {
          const visibleEntry = entries
            .filter(entry => entry.isIntersecting)
            .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
          const turnId = visibleEntry?.target.getAttribute("data-turn-id");
          if (turnId) setActiveTurnId(turnId);
        },
        { threshold: [0.15, 0.5] },
      );
      observerRef.current = observer;
    }

    const observed = observedElementsRef.current;
    for (const [turnId, observedEl] of Array.from(observed.entries())) {
      const currentEl = turnRefs.current.get(turnId);
      if (!turnIndexById.has(turnId) || currentEl !== observedEl) {
        observer.unobserve(observedEl);
        observed.delete(turnId);
      }
    }

    for (const turn of turns) {
      const el = turnRefs.current.get(turn.id);
      if (el && !observed.has(turn.id)) {
        observer.observe(el);
        observed.set(turn.id, el);
      }
    }
  }, [turns, turnIndexById]);

  useEffect(() => {
    return () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      observedElementsRef.current.clear();
    };
  }, []);

  const registerTurnNode = useCallback((turnId: string, el: HTMLElement | null) => {
    if (el) turnRefs.current.set(turnId, el);
    else turnRefs.current.delete(turnId);
  }, []);

  const handleCopy = useCallback((turnId: string, markdown: string) => {
    if (!markdown) return;
    void navigator.clipboard?.writeText(markdown).catch(() => {});
    setCopiedTurnId(turnId);
    setTimeout(() => {
      setCopiedTurnId(current => (current === turnId ? "" : current));
    }, 1600);
  }, []);

  const handleRequestRollback = useCallback((turnId: string) => {
    setSelected(turnId);
  }, []);

  const handleOpenDiff = useCallback((path?: string) => {
    onOpenDiffRef.current?.(path);
  }, []);

  const handleHandoff = useCallback(() => {
    onHandoffRef.current?.();
  }, []);

  const handleInspectTrace = useCallback((turnId: string) => {
    onInspectTraceRef.current?.(turnId);
  }, []);

  const stableOnTurnRenderForTest = useCallback((turnId: string) => {
    onTurnRenderForTestRef.current?.(turnId);
  }, []);

  const stableOnMarkdownParseForTest = useCallback((turnId?: string) => {
    if (turnId) onMarkdownParseForTestRef.current?.(turnId);
  }, []);

  const canInspectTrace = Boolean(onInspectTrace);
  const canHandoff = Boolean(onHandoff);

  const { inlineOptimisticByTurnId, suppressedOptimisticIds } = useMemo(() => {
    const inline = new Map<string, OptimisticTimelineMessage>();
    const suppressed = new Set<string>();
    if (!optimisticMessages?.length) {
      return { inlineOptimisticByTurnId: inline, suppressedOptimisticIds: suppressed };
    }
    for (const item of optimisticMessages) {
      if (item.turnId && turnIndexById.has(item.turnId)) {
        const target = turns[turnIndexById.get(item.turnId)!];
        if (target) {
          if (target.blocks.some(b => b.kind === "user")) {
            suppressed.add(item.id);
          } else if (!inline.has(item.turnId)) {
            inline.set(item.turnId, item);
            suppressed.add(item.id);
          }
        }
      }
    }
    return { inlineOptimisticByTurnId: inline, suppressedOptimisticIds: suppressed };
  }, [optimisticMessages, turns, turnIndexById]);

  const trailingOptimistic = useMemo(() => {
    if (!optimisticMessages?.length) return [];
    return optimisticMessages.filter(item => !suppressedOptimisticIds.has(item.id));
  }, [optimisticMessages, suppressedOptimisticIds]);

  return (
    <div className="timeline-shell">
      <div className="timeline-stream">
        {turns.map((turn, turnIndex) => (
          <TimelineTurnRow
            key={turn.id}
            turn={turn}
            turnIndex={turnIndex}
            busy={busy}
            copied={copiedTurnId === turn.id}
            canInspectTrace={canInspectTrace}
            canHandoff={canHandoff}
            inlineOptimisticText={inlineOptimisticByTurnId.get(turn.id)?.text}
            onCopy={handleCopy}
            onRequestRollback={handleRequestRollback}
            onOpenDiff={handleOpenDiff}
            onHandoff={handleHandoff}
            onInspectTrace={handleInspectTrace}
            registerTurnNode={registerTurnNode}
            onRenderForTest={__onTurnRenderForTest ? stableOnTurnRenderForTest : undefined}
            onMarkdownParseForTest={__onMarkdownParseForTest ? stableOnMarkdownParseForTest : undefined}
          />
        ))}
        {trailingOptimistic.map((item, idx) => {
          const date = new Date(item.createdAtMs);
          return (
            <article
              key={item.id}
              className="turn optimistic-turn"
              data-optimistic-id={item.id}
            >
              <div className="turn-meta">
                <time dateTime={date.toISOString()}>{date.toLocaleString()}</time>
                <span className="tabular">#{turns.length + idx + 1}</span>
              </div>
              <p className="message user optimistic">{item.text}</p>
            </article>
          );
        })}
        {isSilentWaiting && (
          <div className="silent-thinking-row" role="status" aria-live="polite">
            <span className="status-dot running" aria-hidden="true" />
            <span className="silent-thinking-label">思考中…</span>
            {silentElapsedSec >= SILENT_THINKING_THRESHOLD_SEC && (
              <span className="silent-thinking-metrics tabular">
                {" "}
                <span>{formatSilentDuration(silentElapsedSec)}</span>
                {approxTokens !== null && <span>{` · ${formatApproxTokens(approxTokens)}`}</span>}
              </span>
            )}
          </div>
        )}
        <TurnContinuationBanner
          record={continuation}
          busy={continuationBusy}
          onCancel={onCancelContinuation}
        />
      </div>

      {turns.length >= 2 && (
        <nav className="outline-rail" aria-label="对话大纲">
          {turns.map((turn, index) => {
            const current = activeTurnId === turn.id;
            const hovered = hoveredTurnId === turn.id;
            return (
              <div
                key={turn.id}
                className="outline-tick-wrap"
                onMouseEnter={() => setHoveredTurnId(turn.id)}
                onMouseLeave={() => setHoveredTurnId(cur => (cur === turn.id ? "" : cur))}
              >
                <button
                  type="button"
                  className="outline-tick"
                  title={turn.preview}
                  aria-label={`跳转到第 ${index + 1} 轮：${turn.preview}`}
                  aria-current={current ? "true" : undefined}
                  onFocus={() => setHoveredTurnId(turn.id)}
                  onBlur={() => setHoveredTurnId(cur => (cur === turn.id ? "" : cur))}
                  onClick={() => {
                    setActiveTurnId(turn.id);
                    turnRefs.current.get(turn.id)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
                  }}
                />
                {hovered && (
                  <div className="outline-preview" role="tooltip">
                    <span className="outline-preview-index">#{index + 1}</span>
                    <span className="outline-preview-text">{turn.preview}</span>
                  </div>
                )}
              </div>
            );
          })}
        </nav>
      )}

      <Dialog title="回滚到此轮前？" open={!!selected && turnIndexById.has(selected)} onOpenChange={() => setSelected(undefined)}>
        <p>工作区将恢复到该轮开始前的快照，此轮及后续对话将从时间线移除。</p>
        <div className="row justify-end">
          <Button onClick={() => setSelected(undefined)}>取消</Button>
          <Button
            className="primary"
            disabled={busy}
            onClick={() => {
              onRollback(selected!);
              setSelected(undefined);
            }}
          >
            确认回滚
          </Button>
        </div>
      </Dialog>
    </div>
  );
}

import type { ThreadEvent } from "@hitch/protocol";
import { eventText, isRollback, isTerminalTurnEvent, type OptimisticTimelineMessage } from "@hitch/ui-core";

export type OptimisticUserMessage = {
  id: string;
  submitSeq: number;
  bucketKey: string;
  text: string;
  rawText: string;
  createdAtMs: number;
  baseSeqWatermark: number;
  turnId?: string;
  /** True while the originating send/prompt RPC has not yet settled with a turn_id or error. */
  inFlight?: boolean;
  uncertainDisconnect?: boolean;
  disconnectReconnectEpoch?: number;
  navEpoch: number;
  /** Non-null only while a blank-page thread.create is finishing activation. */
  pendingBlankEpoch?: number;
};

const SERVER_REPLAY_PAGE_SIZE = 100;
const SERVER_REPLAY_BYTE_CAP = 96 * 1024;
const LARGE_MESSAGE_BYTE_THRESHOLD = 64 * 1024;

export function isUncertainDisconnectError(err: unknown, connectionState: string): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") return false;
  const msg = (err as Error | null)?.message ?? String(err);
  return /WebSocket disconnected/i.test(msg) || connectionState !== "connected";
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function approxEventsBytes(events: readonly ThreadEvent[]): number {
  let total = 0;
  for (const ev of events) {
    try {
      total += JSON.stringify(ev).length + 1;
    } catch {
      total += 256;
    }
    if (total >= SERVER_REPLAY_BYTE_CAP) return total;
  }
  return total;
}

/**
 * Determines whether the initial `thread.subscribe` RPC response might still be
 * followed by streamed replay `event.thread_event` notifications (for example,
 * because the server truncated the initial response at ~127 KiB / 100 events,
 * the message itself is large enough to spill past the initial packet, or a new
 * `turn_started` arrived whose `user_message` is in the next notification frame).
 */
export function isReplayPotentiallyIncomplete(
  item: Pick<OptimisticUserMessage, "text" | "baseSeqWatermark" | "turnId">,
  replayEvents: readonly ThreadEvent[],
  latestEvents: readonly ThreadEvent[],
): boolean {
  if (utf8ByteLength(item.text) >= LARGE_MESSAGE_BYTE_THRESHOLD) return true;
  if (replayEvents.length >= SERVER_REPLAY_PAGE_SIZE) return true;
  if (approxEventsBytes(replayEvents) >= SERVER_REPLAY_BYTE_CAP) return true;

  const afterWatermark = latestEvents.filter(ev => ev.seq > item.baseSeqWatermark);
  if (afterWatermark.length >= SERVER_REPLAY_PAGE_SIZE) return true;
  if (approxEventsBytes(afterWatermark) >= SERVER_REPLAY_BYTE_CAP) return true;

  const turnsWithUserMessage = new Set<string>();
  const startedTurns = new Set<string>();
  for (const ev of afterWatermark) {
    if (ev.event_kind === "user_message") {
      turnsWithUserMessage.add(ev.turn_id);
    } else if (ev.event_kind === "turn_started") {
      startedTurns.add(ev.turn_id);
    }
  }
  for (const turnId of startedTurns) {
    if (!turnsWithUserMessage.has(turnId)) return true;
  }

  return false;
}

function eventMatchesOptimistic(
  ev: ThreadEvent,
  item: OptimisticUserMessage,
  consumedEventSeqs: Set<number>,
  allowTextFallback: boolean,
): boolean {
  if (ev.seq <= item.baseSeqWatermark) return false;
  if (consumedEventSeqs.has(ev.seq)) return false;

  if (isRollback(ev)) {
    const payload = ev.payload;
    const before =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload.seq_before_turn : undefined;
    const rolledTurn =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload.rolled_back_to_turn_id : undefined;
    if (item.turnId && rolledTurn === item.turnId) return true;
    if (allowTextFallback && typeof before === "number" && before <= item.baseSeqWatermark) return true;
    if (item.turnId && typeof before === "number" && before <= item.baseSeqWatermark) return true;
    return false;
  }

  if (ev.event_kind === "user_message") {
    // Once turn_id is known, NEVER fall back to text matching against a different turn_id.
    if (item.turnId) {
      if (ev.turn_id === item.turnId) {
        consumedEventSeqs.add(ev.seq);
        return true;
      }
      return false;
    }
    if (allowTextFallback && eventText(ev).trim() === item.text) {
      consumedEventSeqs.add(ev.seq);
      return true;
    }
    return false;
  }

  if (item.turnId && ev.turn_id === item.turnId && isTerminalTurnEvent(ev)) {
    return true;
  }

  return false;
}

/**
 * Reconciles optimistic entries for a given thread against authoritative server
 * events. Returns the original list reference when nothing changes.
 *
 * Entries still `inFlight` without a known `turnId` are NOT destroyed by
 * text-only fallback so recoverable `rawText` is preserved until the RPC
 * confirms or fails; render-time display deduplication is handled separately in
 * `selectOptimisticForView`.
 */
export function reconcileOptimisticWithEvents(
  items: readonly OptimisticUserMessage[],
  eventsByThread: Record<string, ThreadEvent[] | undefined>,
): OptimisticUserMessage[] {
  if (items.length === 0) return items as OptimisticUserMessage[];

  const consumedByThread = new Map<string, Set<number>>();
  let changed = false;
  const next: OptimisticUserMessage[] = [];

  for (const item of items) {
    if (!item.bucketKey) {
      next.push(item);
      continue;
    }
    const threadEvents = eventsByThread[item.bucketKey];
    if (!threadEvents || threadEvents.length === 0) {
      next.push(item);
      continue;
    }
    const allowTextFallback = !item.turnId && !item.inFlight;
    if (!item.turnId && !allowTextFallback) {
      next.push(item);
      continue;
    }
    let consumed = consumedByThread.get(item.bucketKey);
    if (!consumed) {
      consumed = new Set();
      consumedByThread.set(item.bucketKey, consumed);
    }
    let matched = false;
    for (const ev of threadEvents) {
      if (eventMatchesOptimistic(ev, item, consumed, allowTextFallback)) {
        matched = true;
        break;
      }
    }
    if (matched) {
      changed = true;
    } else {
      next.push(item);
    }
  }

  return changed ? next : (items as OptimisticUserMessage[]);
}

/**
 * Pure render-time projection of optimistic bubbles for the current view.
 * Filters out bubbles already matched by the same render's authoritative
 * `activeEvents` snapshot so DOM reconciliation never flashes `[2, 1]`.
 */
export function selectOptimisticForView(
  items: readonly OptimisticUserMessage[],
  activeId: string,
  currentNavEpoch: number,
  activeEvents?: readonly ThreadEvent[],
): OptimisticTimelineMessage[] {
  if (items.length === 0) return [];
  const consumed = new Set<number>();
  const visible: OptimisticTimelineMessage[] = [];
  for (const item of items) {
    if (activeId) {
      if (item.bucketKey !== activeId) continue;
      if (activeEvents && activeEvents.length > 0) {
        const allowTextFallback = !item.turnId;
        let alreadyAuthoritative = false;
        for (const ev of activeEvents) {
          if (eventMatchesOptimistic(ev, item, consumed, allowTextFallback)) {
            alreadyAuthoritative = true;
            break;
          }
        }
        if (alreadyAuthoritative) continue;
      }
      visible.push({
        id: item.id,
        text: item.text,
        createdAtMs: item.createdAtMs,
        turnId: item.turnId,
      });
    } else if (
      (item.bucketKey === "" && item.navEpoch === currentNavEpoch) ||
      (item.pendingBlankEpoch !== undefined && item.pendingBlankEpoch === currentNavEpoch)
    ) {
      visible.push({
        id: item.id,
        text: item.text,
        createdAtMs: item.createdAtMs,
        turnId: item.turnId,
      });
    }
  }
  return visible;
}

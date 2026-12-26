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
  uncertainDisconnect?: boolean;
  disconnectReconnectEpoch?: number;
  navEpoch: number;
  /** Non-null only while a blank-page thread.create is finishing activation. */
  pendingBlankEpoch?: number;
};

export function isUncertainDisconnectError(err: unknown, connectionState: string): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === "number") return false;
  const msg = (err as Error | null)?.message ?? String(err);
  return /WebSocket disconnected/i.test(msg) || connectionState !== "connected";
}

function eventMatchesOptimistic(
  ev: ThreadEvent,
  item: OptimisticUserMessage,
  consumedEventSeqs: Set<number>,
): boolean {
  if (ev.seq <= item.baseSeqWatermark) return false;
  if (consumedEventSeqs.has(ev.seq)) return false;

  if (isRollback(ev)) {
    const payload = ev.payload;
    const before =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload.seq_before_turn : undefined;
    const rolledTurn =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload.rolled_back_to_turn_id : undefined;
    if (typeof before === "number" && before <= item.baseSeqWatermark) return true;
    if (item.turnId && rolledTurn === item.turnId) return true;
    return false;
  }

  if (ev.event_kind === "user_message") {
    if (item.turnId && ev.turn_id === item.turnId) {
      consumedEventSeqs.add(ev.seq);
      return true;
    }
    if (eventText(ev).trim() === item.text) {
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
    let consumed = consumedByThread.get(item.bucketKey);
    if (!consumed) {
      consumed = new Set();
      consumedByThread.set(item.bucketKey, consumed);
    }
    let matched = false;
    for (const ev of threadEvents) {
      if (eventMatchesOptimistic(ev, item, consumed)) {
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

export function selectOptimisticForView(
  items: readonly OptimisticUserMessage[],
  activeId: string,
  currentNavEpoch: number,
): OptimisticTimelineMessage[] {
  if (items.length === 0) return [];
  const visible: OptimisticTimelineMessage[] = [];
  for (const item of items) {
    if (activeId) {
      if (item.bucketKey === activeId) {
        visible.push({
          id: item.id,
          text: item.text,
          createdAtMs: item.createdAtMs,
          turnId: item.turnId,
        });
      }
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

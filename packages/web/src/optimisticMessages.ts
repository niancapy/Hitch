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
  /** True when the thread's pre-send paginated replay had not been confirmed caught up via authoritative last_seq. */
  baselineReplayUncertain?: boolean;
  navEpoch: number;
  /** Non-null only while a blank-page thread.create is finishing activation. */
  pendingBlankEpoch?: number;
};

export const SERVER_REPLAY_PAGE_SIZE = 100;
export const SERVER_REPLAY_BYTE_CAP = 96 * 1024;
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

export function maxEventSeq(events: readonly ThreadEvent[] | undefined): number {
  if (!events || events.length === 0) return 0;
  let max = 0;
  for (const ev of events) {
    if (ev.seq > max) max = ev.seq;
  }
  return max;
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
 * Determines whether the initial `thread.subscribe` RPC response hit the server's
 * page/byte cap (100 events or ~127 KiB) or lags behind a known authoritative `last_seq`,
 * meaning trailing `event.thread_event` replay notifications may still be in flight.
 */
export function isInitialReplayPotentiallyTruncated(
  replayEvents: readonly ThreadEvent[],
  latestEvents: readonly ThreadEvent[],
  knownLastSeq?: number,
): boolean {
  if (typeof knownLastSeq === "number" && maxEventSeq(latestEvents) < knownLastSeq) {
    return true;
  }
  if (replayEvents.length >= SERVER_REPLAY_PAGE_SIZE) return true;
  if (approxEventsBytes(replayEvents) >= SERVER_REPLAY_BYTE_CAP) return true;
  return false;
}

/**
 * Returns true when the server has given an explicit signal that more replay events
 * are still streaming (e.g., page/byte truncation, `maxSeq < knownLastSeq`, or a
 * `turn_started` event after the watermark whose `user_message` has not arrived yet).
 */
export function hasExplicitIncompleteReplaySignal(
  item: Pick<OptimisticUserMessage, "baseSeqWatermark">,
  replayEvents: readonly ThreadEvent[],
  latestEvents: readonly ThreadEvent[],
  knownLastSeq?: number,
): boolean {
  if (isInitialReplayPotentiallyTruncated(replayEvents, latestEvents, knownLastSeq)) {
    return true;
  }

  const afterWatermark = latestEvents.filter(ev => ev.seq > item.baseSeqWatermark);
  if (afterWatermark.length >= SERVER_REPLAY_PAGE_SIZE) return true;
  if (approxEventsBytes(afterWatermark) >= SERVER_REPLAY_BYTE_CAP) return true;

  const turnsWithUserMessage = new Set<string>();
  const terminalTurns = new Set<string>();
  const startedTurns = new Set<string>();
  for (const ev of afterWatermark) {
    if (ev.event_kind === "user_message") {
      turnsWithUserMessage.add(ev.turn_id);
    } else if (ev.event_kind === "turn_started") {
      startedTurns.add(ev.turn_id);
    } else if (isTerminalTurnEvent(ev)) {
      terminalTurns.add(ev.turn_id);
    }
  }
  for (const turnId of startedTurns) {
    if (!turnsWithUserMessage.has(turnId) && !terminalTurns.has(turnId)) return true;
  }

  return false;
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
  knownLastSeq?: number,
): boolean {
  if (utf8ByteLength(item.text) >= LARGE_MESSAGE_BYTE_THRESHOLD) return true;
  return hasExplicitIncompleteReplaySignal(item, replayEvents, latestEvents, knownLastSeq);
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
    // Unrelated rollbacks of older turns (seq_before_turn <= baseSeqWatermark) MUST NEVER
    // cancel an unknown-turn or different-turn optimistic submission and destroy its draft.
    if (!item.turnId) return false;
    const payload = ev.payload;
    const rolledTurn =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload.rolled_back_to_turn_id : undefined;
    return ev.turn_id === item.turnId || rolledTurn === item.turnId;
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
 * Infers a pending `turn_id` for a retracted uncertain-disconnect submission ONLY when
 * continuous post-watermark replay observed a single newly started turn awaiting its
 * `user_message` (no empty replay, no other turns, no terminal turns, and baseline replay
 * was certain). This preserves delayed confirmation for huge messages without ever letting
 * an unbound draft match an unrelated future turn.
 */
export function inferPendingTurnIdForRetractedOptimistic(
  item: Pick<OptimisticUserMessage, "baseSeqWatermark" | "turnId" | "baselineReplayUncertain">,
  latestEvents: readonly ThreadEvent[] | undefined,
): string | undefined {
  if (item.turnId || item.baselineReplayUncertain) return undefined;
  if (!latestEvents || latestEvents.length === 0) return undefined;

  const afterWatermark = latestEvents.filter(ev => ev.seq > item.baseSeqWatermark);
  if (afterWatermark.length === 0) return undefined;

  const startedTurns = new Set<string>();
  for (const ev of afterWatermark) {
    if (ev.event_kind === "user_message" || isTerminalTurnEvent(ev) || isRollback(ev)) {
      return undefined;
    }
    if (ev.event_kind === "turn_started") {
      startedTurns.add(ev.turn_id);
      if (startedTurns.size > 1) return undefined;
    }
  }

  if (startedTurns.size !== 1) return undefined;
  return startedTurns.values().next().value;
}

/**
 * Returns true when an auto-restored draft bound only by an `inferredTurnId` has lost
 * its attribution evidence (e.g., another turn arrived, the inferred turn received a
 * different `user_message`, or the inferred turn terminated/rolled back). Once disarmed,
 * the draft is permanently preserved and will never be auto-retracted by future turns.
 */
export function shouldDisarmAutoRestoredDraft(
  events: readonly ThreadEvent[] | undefined,
  draft: {
    trimmedText: string;
    baseSeqWatermark: number;
    turnId?: string;
    inferredTurnId?: string;
    baselineReplayUncertain?: boolean;
  },
): boolean {
  if (draft.turnId) return false;
  if (draft.baselineReplayUncertain || !draft.inferredTurnId) return true;
  if (!events || events.length === 0) return false;

  for (const ev of events) {
    if (ev.seq <= draft.baseSeqWatermark) continue;
    if (ev.turn_id !== draft.inferredTurnId) {
      if (ev.event_kind === "turn_started" || ev.event_kind === "user_message") {
        return true;
      }
      continue;
    }
    if (ev.event_kind === "user_message") {
      if (eventText(ev).trim() !== draft.trimmedText) return true;
      continue;
    }
    if (isTerminalTurnEvent(ev) || isRollback(ev)) {
      return true;
    }
  }
  return false;
}

/**
 * Checks whether an authoritative `user_message` matching an auto-restored draft
 * has arrived after its watermark, so an unedited auto-restored duplicate draft
 * can be safely retracted.
 *
 * Requires explicit attribution evidence: either an exact known `turnId`, or an
 * `inferredTurnId` captured from a continuous post-watermark `turn_started` while
 * baseline replay was certain. Never falls back to unbound text matching.
 */
export function matchesAuthoritativeUserMessageForDraft(
  events: readonly ThreadEvent[] | undefined,
  draft: {
    trimmedText: string;
    baseSeqWatermark: number;
    turnId?: string;
    inferredTurnId?: string;
    baselineReplayUncertain?: boolean;
  },
): boolean {
  if (!events || events.length === 0) return false;
  if (!draft.turnId && (draft.baselineReplayUncertain || !draft.inferredTurnId)) {
    return false;
  }
  for (const ev of events) {
    if (ev.seq <= draft.baseSeqWatermark) continue;
    if (ev.event_kind !== "user_message") continue;
    if (draft.turnId) {
      if (ev.turn_id === draft.turnId) return true;
      continue;
    }
    if (ev.turn_id === draft.inferredTurnId && eventText(ev).trim() === draft.trimmedText) {
      return true;
    }
  }
  return false;
}

/**
 * Reconciles optimistic entries for a given thread against authoritative server
 * events. Returns the original list reference when nothing changes.
 *
 * Entries still `inFlight` without a known `turnId`, or sent while paginated
 * replay baseline was unconfirmed (`baselineReplayUncertain`), are NOT destroyed
 * by text-only fallback so recoverable `rawText` is never lost; render-time
 * display deduplication is handled separately in `selectOptimisticForView`.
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
    const allowTextFallback = !item.turnId && !item.inFlight && !item.baselineReplayUncertain;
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

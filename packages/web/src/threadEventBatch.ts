import type { ThreadEvent } from "@hitch/protocol";
import { isRollback, projectVisibleEvents } from "@hitch/ui-core";

export function isBatchableDeltaEvent(event: Pick<ThreadEvent, "event_kind">): boolean {
  return event.event_kind === "assistant_delta" || event.event_kind === "thought_delta";
}

/**
 * Appends a batch of events for one thread in a single array allocation on the
 * common strictly-increasing non-rollback path, while preserving exact `seq`
 * deduplication, ordering, and rollback projection on edge paths.
 */
export function appendThreadEventsBatch(
  existing: readonly ThreadEvent[] | undefined,
  incoming: readonly ThreadEvent[],
): ThreadEvent[] {
  if (incoming.length === 0) {
    return existing ? (existing as ThreadEvent[]) : [];
  }

  let hasRollback = false;
  let strictlyIncreasing = true;
  let prevSeq = existing && existing.length > 0 ? existing.at(-1)!.seq : -1;

  for (let i = 0; i < incoming.length; i += 1) {
    const ev = incoming[i]!;
    if (isRollback(ev)) {
      hasRollback = true;
    }
    if (ev.seq <= prevSeq) {
      strictlyIncreasing = false;
    }
    prevSeq = ev.seq;
  }

  if (strictlyIncreasing && !hasRollback) {
    return existing && existing.length > 0 ? existing.concat(incoming) : incoming.slice();
  }

  // Fallback path: exact seq deduplication + ordering + rollback projection.
  const bySeq = new Map<number, ThreadEvent>();
  if (existing) {
    for (const ev of existing) {
      bySeq.set(ev.seq, ev);
    }
  }
  for (const ev of incoming) {
    if (!bySeq.has(ev.seq)) {
      bySeq.set(ev.seq, ev);
    }
  }
  const merged = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
  return hasRollback ? projectVisibleEvents(merged) : merged;
}

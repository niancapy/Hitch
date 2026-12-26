/**
 * Single lossless rollback entry for failed prompt submissions (PM-560).
 *
 * Writes `failedText` back into `prevDrafts[threadId]` regardless of which thread
 * is currently active. If the user has already typed new text in that thread,
 * `failedText` is prepended before the new draft separated by a blank line so
 * neither message is ever overwritten or lost. Because Lody's queue-edit buffer
 * lives in isolated component state, this never disturbs an active queue edit.
 */
export function giveBackUnsentDraft(
  prevDrafts: Record<string, string>,
  threadId: string,
  failedText: string,
): Record<string, string> {
  const restored = failedText.trim();
  if (!restored) return prevDrafts;
  const existing = prevDrafts[threadId] ?? "";
  const merged = existing.trim() ? `${restored}\n\n${existing}` : restored;
  if (prevDrafts[threadId] === merged) return prevDrafts;
  return { ...prevDrafts, [threadId]: merged };
}

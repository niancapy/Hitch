/**
 * Single lossless rollback entry for failed prompt submissions (PM-560).
 *
 * Writes `failedText` back into `prevDrafts[threadId]` regardless of which thread
 * is currently active. If the user has already typed new text in that thread,
 * `failedText` is prepended before the new draft separated by a blank line so
 * neither message is ever overwritten or lost. Because Lody's queue-edit buffer
 * lives in isolated component state, this never disturbs an active queue edit.
 */
function isSafeDraftDictKey(key: string): boolean {
  if (key === "") return true;
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
  if (trimmed === "__proto__" || trimmed === "constructor" || trimmed === "prototype") return false;
  return !(key in Object.prototype) && !(trimmed in Object.prototype);
}

export function giveBackUnsentDraft(
  prevDrafts: Record<string, string>,
  threadId: string,
  failedText: string,
): Record<string, string> {
  if (!failedText.trim() || !isSafeDraftDictKey(threadId)) return prevDrafts;
  const rawExisting = Object.prototype.hasOwnProperty.call(prevDrafts, threadId) ? prevDrafts[threadId] : "";
  const existing = typeof rawExisting === "string" ? rawExisting : "";
  const merged = existing.length > 0 ? `${failedText}\n\n${existing}` : failedText;
  if (existing === merged && Object.prototype.hasOwnProperty.call(prevDrafts, threadId)) return prevDrafts;
  const next: Record<string, string> = Object.assign(Object.create(null), prevDrafts);
  next[threadId] = merged;
  return next;
}

import { useState } from "react";
import type { HandoffSource, PtySessionSummary, ThreadSummary, WorkspaceHandoffResult } from "@hitch/protocol";
import { threadStorageNodeId } from "./threadStorage";
import { isSafeKey } from "./workspaceTabs";

export type Session = ThreadSummary | PtySessionSummary;
export type Endpoint = HandoffSource & { origin_node_id: string };
type Link = { from: Endpoint; to: Endpoint; path?: string; manual?: boolean };

export function handoffSource(row: Session): HandoffSource {
  return "thread_id" in row ? { kind: "chat", thread_id: row.thread_id }
    : { kind: "terminal", origin_node_id: row.origin_node_id, pty_id: row.pty_id };
}

export function matches(row: Session, key: Endpoint) {
  return row.origin_node_id === key.origin_node_id && (key.kind === "chat"
    ? "thread_id" in row && row.thread_id === key.thread_id
    : "pty_id" in row && row.pty_id === key.pty_id);
}

function endpoint(value: Endpoint | undefined): Endpoint | undefined {
  if (!value || !isSafeKey(value.origin_node_id)) return;
  const { origin_node_id } = value;
  if (value.kind === "chat" && isSafeKey(value.thread_id)) return { kind: "chat", origin_node_id, thread_id: value.thread_id };
  if (value.kind === "terminal" && isSafeKey(value.pty_id)) return { kind: "terminal", origin_node_id, pty_id: value.pty_id };
}

export function handoffLink(result: WorkspaceHandoffResult, source: Session, controller: string): Link {
  // Legacy thread.handoff may change the executor while the gateway still prepares local history.
  const owner = "thread_id" in source
    ? threadStorageNodeId(source.thread_id, controller, source.origin_node_id) : source.origin_node_id;
  const from = endpoint({ ...result.source, origin_node_id: source.origin_node_id });
  if (!from || !matches(source, from) || (result.from_node_id !== owner && result.from_node_id !== source.origin_node_id) ||
    (result.source.kind === "terminal" && result.source.origin_node_id !== owner)) {
    throw new Error("交接回执与来源不匹配，请用原参数重试。");
  }
  const origin_node_id = result.to_node_id;
  const to = result.target_kind === "chat"
    ? endpoint({ kind: "chat", origin_node_id, thread_id: result.to_thread_id ?? "" })
    : endpoint({ kind: "terminal", origin_node_id, pty_id: result.to_pty_id ?? "" });
  if (!to) throw new Error("交接回执缺少会话标识，请用原参数重试。");
  return { from, to, path: result.brief_path, manual: result.requires_manual_copy };
}

function readLinks(key: string): Link[] {
  try {
    const rows = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(rows)) return rows.flatMap(row => {
      const from = endpoint(row?.from);
      const to = endpoint(row?.to);
      return from && to ? [{ from, to }] : [];
    });
  } catch { /* Local preferences may be unavailable. */ }
  return [];
}

// The list RPCs expose sessions but no link index. Cache only receipt keys, scoped to this controller.
export function useHandoffLinks(controller?: string) {
  const key = "hitch.handoff.v1." + controller;
  const [cache, setCache] = useState(() => ({ key, links: controller ? readLinks(key) : [] }));
  if (cache.key !== key) setCache({ key, links: controller ? readLinks(key) : [] });
  function remember(link: Link) {
    const byTarget = new Map<string, Link>();
    for (const entry of [link, ...cache.links, ...readLinks(key)]) {
      const id = JSON.stringify(entry.to);
      if (!byTarget.has(id)) byTarget.set(id, entry);
    }
    const links = Array.from(byTarget.values());
    setCache({ key, links });
    try {
      localStorage.setItem(key, JSON.stringify(links.map(({ from, to }) => ({ from, to }))));
    } catch { /* Keep navigation available for this page. */ }
  }
  return { links: cache.links, remember };
}

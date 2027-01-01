import { useEffect, useRef, useState } from "react";
import type { RoomMessage } from "@hitch/protocol";
import type { Gateway } from "./Bots";

export function mentionAt(text: string, caret: number) {
  const prefix = text.slice(0, caret);
  const match = /(?<![a-z0-9_@])@([a-z0-9_-]*)$/i.exec(prefix);
  if (!match) return null;

  let fence = "";
  let inline = 0;
  for (const line of prefix.split("\n")) {
    const trimmed = line.trimStart();
    const marker = /^(?:`{3,}|~{3,})/.exec(trimmed)?.[0];
    if (fence) {
      if (marker?.startsWith(fence) && !trimmed.slice(marker.length).trim()) fence = "";
      continue;
    }
    // A backtick in the info string rules out a fence, even at the start of a line.
    if (marker && (marker[0] === "~" || !trimmed.slice(marker.length).includes("`"))) {
      fence = marker;
      inline = 0;
      continue;
    }
    for (const run of line.match(/`+/g) ?? []) {
      if (!inline) inline = run.length;
      else if (inline === run.length) inline = 0;
    }
  }
  return fence || inline ? null : { start: match.index, query: match[1]!.toLowerCase() };
}

export function mergeMessages(id: string, previous: RoomMessage[], batch: RoomMessage[]) {
  const rows = new Map(previous.map(row => [row.message_id, row]));
  for (const row of batch) if (row.group_id === id) rows.set(row.message_id, row);
  return Array.from(rows.values()).sort((a, b) => a.seq - b.seq);
}

const limit = 50;

export function useRoomHistory({ client, botsReady, roomEvents, reconnectEpoch }: Gateway, group_id: string, sync: number) {
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const oldest = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const cursor = useRef<number | null>(null);
  const version = useRef(0);
  const page = (since: number) => client.groupListMessages({ group_id, since, limit: limit + 1 });
  const merge = (batch: RoomMessage[]) => setMessages(rows => mergeMessages(group_id, rows, batch));

  // There is no backwards cursor. Seek the last 50 rows with an extra row as a probe.
  // Migrated sequences can have gaps, so subtracting 50 from a sequence is only a starting guess.
  async function readWindow(ticket: number, before = Infinity) {
    let low = 0;
    let high = before;
    let since = before === Infinity ? 0 : Math.max(0, before - limit - 1);
    // Doubling and bisecting a stable 53-bit sequence takes at most 106 probes.
    for (let step = 0; ticket === version.current; step++) {
      if (step >= 128) throw new Error("群历史分页未收敛，请重试。");
      const rows = (await page(since)).filter(row => row.group_id === group_id && row.seq < before);
      if (ticket !== version.current) return;
      if (!since) oldest.current = rows[0]?.seq ?? 0;
      if (rows.length === limit || (rows.length < limit && since === low)) return rows;
      if (rows.length > limit) {
        low = rows[0]!.seq;
        if (low <= since) throw new Error("群历史游标无效");
        if (high !== Infinity && low >= high) {
          if (before !== Infinity) throw new Error("群历史分页范围已变化，请重新加载。");
          high = Infinity;
        }
      } else high = since;
      since = high === Infinity
        ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(since * 2, rows[limit]!.seq - 1))
        : low + Math.floor((high - low) / 2);
    }
  }

  useEffect(() => {
    if (!botsReady) return;
    const ticket = ++version.current;
    roomEvents.current.onGroupMessageReceived = message => {
      if (message.group_id === group_id) merge([message]);
    };
    async function refresh() {
      setError("");
      setLoading(true);
      try {
        // Only a completed forward read can advance the cursor. Pushes may skip a sequence.
        if (cursor.current === null) {
          const rows = await readWindow(ticket);
          if (!rows) return;
          merge(rows);
          cursor.current = rows.at(-1)?.seq ?? 0;
          return;
        }
        while (ticket === version.current) {
          const rows = await page(cursor.current);
          if (ticket !== version.current || !rows.length) return;
          const last = rows.at(-1)!;
          if (last.group_id !== group_id || last.seq <= cursor.current) throw new Error("群历史游标无效");
          merge(rows);
          cursor.current = last.seq;
          if (rows.length <= limit) return;
        }
      } catch (cause) {
        if (ticket === version.current) setError(String(cause));
      } finally {
        if (ticket === version.current) setLoading(false);
      }
    }
    void refresh();
    return () => {
      version.current++;
      delete roomEvents.current.onGroupMessageReceived;
    };
  }, [client, botsReady, group_id, sync, reconnectEpoch]);

  const first = messages[0]?.seq;
  async function earlier() {
    if (loading || !first) return;
    const ticket = version.current;
    setLoading(true);
    try {
      const rows = await readWindow(ticket, first);
      if (!rows) return;
      merge(rows);
      setError("");
    } catch (cause) {
      if (ticket === version.current) setError(String(cause));
    } finally {
      if (ticket === version.current) setLoading(false);
    }
  }
  return { messages, loading, error, earlier: first && oldest.current && first > oldest.current ? earlier : undefined };
}

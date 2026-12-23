import { afterEach, expect, it, vi } from "vitest";
import { HitchRpcClient, type ThreadEvent } from "../src";

class Socket {
  sent: { id: number; method: string; params: unknown }[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  close() { this.onclose?.(); }
  send(data: string) { this.sent.push(JSON.parse(data)); }
  receive(body: object) { this.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", ...body }) }); }
}

function event(seq: number, thread_id = "a"): ThreadEvent {
  return { thread_id, seq, turn_id: "t", item_id: null, event_kind: "assistant_delta", payload: "x", created_at_ms: 0 };
}

function setup() {
  vi.useFakeTimers();
  const first = new Socket();
  const second = new Socket();
  const events: number[] = [];
  const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  const client = new HitchRpcClient("ws://test/ws", {
    socketFactory: factory,
    onThreadEvent: e => events.push(e.seq),
    timeoutMs: 1000,
  });
  client.connect();
  first.onopen!();
  return { client, first, second, events, factory };
}

afterEach(() => { vi.useRealTimers(); });

it("switches 140 threads under a 128-slot limit and catches up from the retained cursor", async () => {
  const { client, first, events } = setup();
  const active = new Set<string>();
  const cursors: number[] = [];
  first.send = data => {
    const { id, method, params: { thread_id, after_seq } } = JSON.parse(data);
    if (method === "thread.unsubscribe") {
      first.receive({ id, result: { unsubscribed: active.delete(thread_id) } });
      return;
    }
    expect(method).toBe("thread.subscribe");
    if (!active.has(thread_id) && active.size >= 128) {
      first.receive({ id, error: { code: 429, message: "Subscription limit" } });
      return;
    }
    active.add(thread_id);
    if (thread_id === "0") cursors.push(after_seq);
    first.receive({ id, result: [event(after_seq + 1, thread_id)] });
  };
  for (let i = 0; i < 140; i++) {
    const thread_id = String(i);
    const subscription = client.threadSubscribe({ thread_id, after_seq: 0 });
    await expect(subscription).resolves.toEqual([event(1, thread_id)]);
    if (i === 0) first.receive({ method: "event.thread_event", params: { event: event(2, "0") } });
    await subscription.unsubscribe();
  }
  expect(active.size).toBe(0);
  first.receive({ method: "event.thread_event", params: { event: event(4, "0") } });
  const resumed = client.threadSubscribe({ thread_id: "0", after_seq: 0 });
  await expect(resumed).resolves.toEqual([event(3, "0")]);
  expect(cursors).toEqual([0, 2]);
  expect(events).toHaveLength(142);
  client.disconnect();
});

it("releases only the last listener and skips offline releases on reconnect", async () => {
  const { client, first, second, events } = setup();
  const a = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  const other = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  first.receive({ id: 1, result: [event(1)] });
  await Promise.all([a, other]);
  await a.unsubscribe();
  await a.unsubscribe();
  expect(first.sent.map(call => call.method)).toEqual(["thread.subscribe"]);
  first.receive({ method: "event.thread_event", params: { event: event(2) } });
  expect(events).toEqual([1, 2]);
  first.close();
  await other.unsubscribe();
  await vi.advanceTimersToNextTimerAsync();
  second.onopen!();
  expect(second.sent).toEqual([]);
  const resumed = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  expect(second.sent[0]?.params).toEqual({ thread_id: "a", after_seq: 2 });
  second.receive({ id: 2, result: [event(3)] });
  await resumed;
  const release = client.threadUnsubscribe("a");
  expect(second.sent[1]).toMatchObject({ method: "thread.unsubscribe", params: { thread_id: "a" } });
  second.receive({ id: 3, result: { unsubscribed: true } });
  await release;
  client.disconnect();
});

it("ignores a stale replay after an immediate unsubscribe and resubscribe", async () => {
  const { client, first, events } = setup();
  const old = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  const release = old.unsubscribe();
  const current = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  first.receive({ id: 2, result: { unsubscribed: true } });
  first.receive({ id: 1, result: [event(9)] });
  first.receive({ id: 3, result: [event(1)] });
  await Promise.all([old, release, current]);
  expect(events).toEqual([1]);
  client.disconnect();
});

it("resumes each thread at its own cursor and merges replay before concurrent pushes", async () => {
  const { client, first, second, events, factory } = setup();
  const a = client.threadSubscribe({ thread_id: "a", after_seq: 0 });
  const b = client.threadSubscribe({ thread_id: "b", after_seq: 9 });
  first.receive({ id: 1, result: [event(1)] });
  first.receive({ id: 2, result: [] });
  await Promise.all([a, b]);
  for (const seq of [2, 3, 3]) first.receive({ method: "event.thread_event", params: { event: event(seq) } });
  first.close();
  expect(client.state).toBe("reconnecting");
  await vi.advanceTimersToNextTimerAsync();
  second.onopen!();
  expect(second.sent).toEqual([
    { jsonrpc: "2.0", id: 3, method: "thread.subscribe", params: { thread_id: "a", after_seq: 3 } },
    { jsonrpc: "2.0", id: 4, method: "thread.subscribe", params: { thread_id: "b", after_seq: 9 } },
  ]);
  second.receive({ method: "event.thread_event", params: { event: event(5) } });
  second.receive({ id: 3, result: [event(3), event(4), event(5)] });
  second.receive({ id: 4, result: [] });
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toEqual([1, 2, 3, 4, 5]);
  const release = a.unsubscribe();
  expect(second.sent.at(-1)).toMatchObject({ method: "thread.unsubscribe", params: { thread_id: "a" } });
  second.receive({ id: 5, result: { unsubscribed: true } });
  await release;
  client.disconnect();
  await vi.runAllTimersAsync();
  expect(factory).toHaveBeenCalledTimes(2);
});

it("keeps other subscriptions online after a server rejects a missing thread", async () => {
  const { client, first } = setup();
  const missing = client.threadSubscribe({ thread_id: "missing", after_seq: 0 });
  first.receive({ id: 1, error: { code: 404, message: "Unknown thread" } });
  await expect(missing).rejects.toMatchObject({ code: 404 });
  expect(client.state).toBe("connected");
  client.disconnect();
});

it("correlates out-of-order replies, rejects mixed envelopes, timeouts and interrupted writes", async () => {
  const { client, first } = setup();
  const list = client.threadList();
  const inbox = client.inboxList();
  first.receive({ id: 2, result: [] });
  first.receive({ id: 1, error: { code: -1, message: "conflict" } });
  await expect(inbox).resolves.toEqual([]);
  await expect(list).rejects.toMatchObject({ code: -1 });
  const mixed = client.inboxList();
  first.receive({ id: 3, result: null, error: { code: -1, message: "bad" } });
  await expect(mixed).rejects.toThrow(/JSON-RPC/);
  const timeout = expect(client.threadList()).rejects.toThrow(/timeout/);
  await vi.advanceTimersByTimeAsync(1000);
  await timeout;
  const write = client.threadPrompt({ thread_id: "a", text: "hello" });
  first.close();
  await expect(write).rejects.toThrow(/disconnect/);
  client.disconnect();
});

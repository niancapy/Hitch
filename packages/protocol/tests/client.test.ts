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

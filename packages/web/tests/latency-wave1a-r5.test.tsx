import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ThreadEvent,
} from "@hitch/protocol";
import { App } from "../src/App";

const codex: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  default_model: null,
  default_effort: null,
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

const localSettings: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "local",
  display_name: "Local",
  os_arch: "test",
  daemon_version: "2",
  config_revision: 1,
  worktree_root: "/test",
  enable_os_sandbox: false,
  auto_allow_command_prefixes: [],
  today_api_spent_usd: 0,
  daily_api_cap_usd: 10,
  builtin_pi_providers: [],
  agent_configs: [codex],
  agent_probes: [],
};

function quota(node_id: string) {
  return {
    node_id,
    cooldowns: [],
    budget: {
      node_id,
      utc_date: "2026-12-26",
      today_spent_usd: 0,
      daily_cap_usd: 10,
      budget_reached: false,
      entries: [],
    },
  };
}

function mkEvent(
  thread_id: string,
  seq: number,
  turn_id: string,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
): ThreadEvent {
  return {
    thread_id,
    turn_id,
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 10,
  };
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function mountApp(
  threads: Array<{ thread_id: string; origin_node_id?: string; last_seq?: number; status?: string }> = [{ thread_id: "t1" }],
  initial: Record<string, unknown> = {},
) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ node_id: "local", display_name: "Local" }),
    }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(media, { addListener: vi.fn(), removeListener: vi.fn() }),
  );

  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "group.list": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => quota(target_node_id),
    "hosts.list": {
      local_node_id: "local",
      local_display_name: "Local",
      servers: [],
      ssh_targets: [],
    },
    "node.settings_get": () => localSettings,
    "node.builtin_pi_providers_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      config_revision: 1,
      providers: [],
    }),
    "thread.list": threads.map(t => ({
      thread_id: t.thread_id,
      adapter: { slot: "codex" },
      origin_node_id: t.origin_node_id ?? "local",
      workspace_path: "/example",
      ...(t.last_seq !== undefined ? { last_seq: t.last_seq } : {}),
      ...(t.status !== undefined ? { status: t.status } : {}),
    })),
    "inbox.list": [],
    "inbox.list_proposals": [],
    "thread.subscribe": [],
    "thread.unsubscribe": { unsubscribed: true },
    ...initial,
  };

  const calls: { method: string; params: unknown }[] = [];
  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string | Uint8Array) {
      if (typeof data !== "string") return;
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      function respond(value: unknown) {
        const body = value instanceof Error
          ? { error: { code: 409, message: value.message } }
          : { result: value };
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
      }
      if (result instanceof Promise) void result.then(respond);
      else respond(result);
    },
  };

  const factory = vi.fn().mockReturnValue(socket);
  render(<App socketFactory={factory} />);
  await act(async () => socket.onopen!());

  function push(method: string, params: object) {
    act(() => socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) }));
  }

  return { calls, replies, push, socket };
}

async function click(label: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: label }));
  });
}

function typeIn(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("Wave 1A round-5 P0 closure (independent thread.list waiter settlement + missing-watermark guard)", () => {
  it("R5-1 [P0-A]: reconnect hosts.list failure before thread.list settles never unlocks cached running t1 or fires spurious thread.queue_enqueue", async () => {
    vi.useFakeTimers();
    let reconnectPhase = 0;
    let resolveReconnectHosts: ((v: unknown) => void) | null = null;
    let resolveReconnectThreadList: ((v: unknown) => void) | null = null;

    const { calls, replies, push, socket } = await mountApp(
      [{ thread_id: "t1", origin_node_id: "local", last_seq: 1, status: "running" }],
      {
        "hosts.list": () => {
          if (reconnectPhase === 0) {
            return { local_node_id: "local", local_display_name: "Local", servers: [], ssh_targets: [] };
          }
          return new Promise(resolve => { resolveReconnectHosts = resolve; });
        },
        "thread.list": () => {
          if (reconnectPhase === 0) {
            return [{
              thread_id: "t1",
              adapter: { slot: "codex" },
              origin_node_id: "local",
              workspace_path: "/example",
              last_seq: 1,
              status: "running",
            }];
          }
          return new Promise(resolve => { resolveReconnectThreadList = resolve; });
        },
        "thread.subscribe": () => [
          mkEvent("t1", 1, "turn-old", "user_message", { text: "Still running before drop" }),
        ],
        "thread.queue_enqueue": () => ({
          item: {
            queue_id: "q-spurious",
            thread_id: "t1",
            position: 1,
            text: "should not enqueue",
            frozen_config: { agent_slot: "codex", permission_mode: "ask" },
            attachments: [],
            status: "queued",
            created_at_ms: 100,
            updated_at_ms: 100,
          },
        }),
      },
    );

    // 1. Open running t1 at seq 1
    await click("Codex · t1");
    expect(screen.getAllByText("Still running before drop").length).toBeGreaterThan(0);

    // 2. Disconnect, then reconnect where hosts.list fails BEFORE thread.list resolves
    await act(async () => { socket.onclose!(); });
    reconnectPhase = 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(resolveReconnectHosts).not.toBeNull();
    expect(resolveReconnectThreadList).not.toBeNull();

    // Fail hosts.list FIRST while thread.list is still pending
    await act(async () => {
      resolveReconnectHosts!(new Error("hosts.list timeout"));
    });

    // 3. Cached running t1 MUST remain submit-blocked and emit 0 thread.queue_enqueue calls
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    const form = textarea.closest("form")!;
    typeIn("消息", "should not enqueue");
    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      fireEvent.click(submitBtn);
      fireEvent.submit(form);
    });
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(textarea.value).toBe("should not enqueue");

    // 4. Now thread.list resolves with idle + last_seq=4 (while trailing seq 2..4 have not arrived yet)
    await act(async () => {
      resolveReconnectThreadList!([{
        thread_id: "t1",
        adapter: { slot: "codex" },
        origin_node_id: "local",
        workspace_path: "/example",
        last_seq: 4,
        status: "idle",
      }]);
    });

    // Still behind last_seq=4 -> MUST still block submit and emit 0 thread.queue_enqueue
    expect((form.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => {
      fireEvent.click(form.querySelector('button[type="submit"]')!);
      fireEvent.submit(form);
    });
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);

    // 5. Trailing replay seq 2..4 finishes turn-old -> t1 unlocks as idle and sends thread.prompt
    push("event.thread_event", {
      event: mkEvent("t1", 2, "turn-old", "assistant_delta", { text: "Done" }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 3, "turn-old", "assistant_delta", { text: "!" }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 4, "turn-old", "turn_completed", { final_text: "Done!" }),
    });

    replies["thread.prompt"] = "turn-fresh";
    const sendBtn = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await click("发送");
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t1", text: "should not enqueue", permission_mode: "ask" },
    });
  });

  it("R5-2 [P0-B]: reconnect hosts.list failure before thread.list settles never unlocks cached idle t1 early or swallows draft on same-text replay", async () => {
    vi.useFakeTimers();
    let reconnectPhase = 0;
    let resolveReconnectHosts: ((v: unknown) => void) | null = null;
    let resolveReconnectThreadList: ((v: unknown) => void) | null = null;

    const { calls, replies, push, socket } = await mountApp(
      [{ thread_id: "t1", origin_node_id: "local", last_seq: 1, status: "idle" }],
      {
        "hosts.list": () => {
          if (reconnectPhase === 1) {
            return new Promise(resolve => { resolveReconnectHosts = resolve; });
          }
          return { local_node_id: "local", local_display_name: "Local", servers: [], ssh_targets: [] };
        },
        "thread.list": () => {
          if (reconnectPhase === 0) {
            return [{
              thread_id: "t1",
              adapter: { slot: "codex" },
              origin_node_id: "local",
              workspace_path: "/example",
              last_seq: 1,
              status: "idle",
            }];
          }
          if (reconnectPhase === 1) {
            return new Promise(resolve => { resolveReconnectThreadList = resolve; });
          }
          return [{
            thread_id: "t1",
            adapter: { slot: "codex" },
            origin_node_id: "local",
            workspace_path: "/example",
            last_seq: 4,
            status: "idle",
          }];
        },
        "thread.subscribe": ({ after_seq }: { after_seq: number }) => {
          const base = [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "T1 initial" })];
          if (reconnectPhase < 2) {
            return base.filter(e => e.seq > after_seq);
          }
          const all = [
            ...base,
            mkEvent("t1", 2, "turn-other", "turn_started", { started_at_ms: 1_700_000_000_020 }),
            mkEvent("t1", 3, "turn-other", "user_message", { text: "again" }),
            mkEvent("t1", 4, "turn-other", "turn_completed", { final_text: "Other finished" }),
          ];
          return all.filter(e => e.seq > after_seq);
        },
      },
    );

    // 1. Open idle t1 at seq 1
    await click("Codex · t1");
    expect(screen.getByText("T1 initial")).toBeTruthy();

    // 2. Disconnect, then reconnect where hosts.list fails BEFORE thread.list resolves
    await act(async () => { socket.onclose!(); });
    reconnectPhase = 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    expect(resolveReconnectHosts).not.toBeNull();
    expect(resolveReconnectThreadList).not.toBeNull();

    await act(async () => {
      resolveReconnectHosts!(new Error("hosts.list timeout"));
    });

    // 3. Cached idle t1 MUST remain blocked while thread.list has not settled
    replies["thread.prompt"] = () => new Promise(() => {});
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    const form = textarea.closest("form")!;
    typeIn("消息", "  again  ");
    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      fireEvent.click(submitBtn);
      fireEvent.submit(form);
    });
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(0);
    expect(textarea.value).toBe("  again  ");

    // 4. Resolve thread.list with last_seq=4 (still waiting for other client's seq 2..4)
    await act(async () => {
      resolveReconnectThreadList!([{
        thread_id: "t1",
        adapter: { slot: "codex" },
        origin_node_id: "local",
        workspace_path: "/example",
        last_seq: 4,
        status: "idle",
      }]);
    });

    expect((form.querySelector('button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);

    // 5. Deliver other client's seq 2..4 ("again"), unlocking t1 at clean watermark=4
    push("event.thread_event", {
      event: mkEvent("t1", 2, "turn-other", "turn_started", { started_at_ms: 1_700_000_000_020 }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 3, "turn-other", "user_message", { text: "again" }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 4, "turn-other", "turn_completed", { final_text: "Other finished" }),
    });

    const sendBtn = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    // 6. Send "  again  " without response, disconnect, reconnect -> draft MUST survive
    await click("发送");
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);

    await act(async () => { socket.onclose!(); });
    reconnectPhase = 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");
  });

  it("R5-3a [P0-App]: genuine thread.list failure on reconnect keeps cached running t1 submit-blocked even after fallback timeout", async () => {
    vi.useFakeTimers();
    let reconnectPhase = 0;

    const { calls, socket } = await mountApp(
      [{ thread_id: "t1", origin_node_id: "local", last_seq: 1, status: "running" }],
      {
        "thread.list": () => {
          if (reconnectPhase === 0) {
            return [{
              thread_id: "t1",
              adapter: { slot: "codex" },
              origin_node_id: "local",
              workspace_path: "/example",
              last_seq: 1,
              status: "running",
            }];
          }
          return new Error("thread.list unavailable");
        },
        "thread.subscribe": () => [
          mkEvent("t1", 1, "turn-old", "user_message", { text: "Running before drop" }),
        ],
        "thread.queue_enqueue": () => ({
          item: {
            queue_id: "q-bad",
            thread_id: "t1",
            position: 1,
            text: "blocked",
            frozen_config: { agent_slot: "codex", permission_mode: "ask" },
            attachments: [],
            status: "queued",
            created_at_ms: 100,
            updated_at_ms: 100,
          },
        }),
      },
    );

    await click("Codex · t1");

    await act(async () => { socket.onclose!(); });
    reconnectPhase = 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    // Advance well past TAIL_REPLAY_FALLBACK_MS (1200ms)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });

    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    const form = textarea.closest("form")!;
    typeIn("消息", "blocked");
    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      fireEvent.click(submitBtn);
      fireEvent.submit(form);
    });
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(textarea.value).toBe("blocked");
  });

  it("R5-3b [P0-App]: genuine thread.list failure on reconnect keeps baselineReplayUncertain=true so unknown-turn disconnect never swallows draft on same-text replay", async () => {
    vi.useFakeTimers();
    let reconnectPhase = 0;

    const { calls, replies, socket } = await mountApp(
      [{ thread_id: "t1", origin_node_id: "local", last_seq: 1, status: "idle" }],
      {
        "thread.list": () => {
          if (reconnectPhase === 0) {
            return [{
              thread_id: "t1",
              adapter: { slot: "codex" },
              origin_node_id: "local",
              workspace_path: "/example",
              last_seq: 1,
              status: "idle",
            }];
          }
          if (reconnectPhase === 1) {
            return new Error("thread.list unavailable");
          }
          return [{
            thread_id: "t1",
            adapter: { slot: "codex" },
            origin_node_id: "local",
            workspace_path: "/example",
            last_seq: 4,
            status: "idle",
          }];
        },
        "thread.subscribe": ({ after_seq }: { after_seq: number }) => {
          const base = [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "T1 initial" })];
          if (reconnectPhase < 2) {
            return base.filter(e => e.seq > after_seq);
          }
          const all = [
            ...base,
            mkEvent("t1", 2, "turn-other", "turn_started", { started_at_ms: 1_700_000_000_020 }),
            mkEvent("t1", 3, "turn-other", "user_message", { text: "again" }),
            mkEvent("t1", 4, "turn-other", "turn_completed", { final_text: "Other finished" }),
          ];
          return all.filter(e => e.seq > after_seq);
        },
      },
    );

    await click("Codex · t1");

    // Reconnect #1: thread.list genuinely fails (returns Error -> waitForThreadList resolves undefined)
    await act(async () => { socket.onclose!(); });
    reconnectPhase = 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    // Advance past TAIL_REPLAY_FALLBACK_MS so idle thread allows sending with baselineReplayUncertain=true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });

    replies["thread.prompt"] = () => new Promise(() => {});
    typeIn("消息", "  again  ");
    await click("发送");
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);

    // Disconnect before prompt returns turn_id, then reconnect #2 replays other-client seq 2..4 ("again")
    await act(async () => { socket.onclose!(); });
    reconnectPhase = 2;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    // Because baselineReplayUncertain remained true, text-only fallback MUST NOT swallow the draft!
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");
  });
});

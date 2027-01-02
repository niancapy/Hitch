import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ThreadEvent,
} from "@hitch/protocol";
import { App } from "../src/App";
import { openThreadInWorkspace } from "./testHelpers";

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

const remoteSettings: NodeSettingsSnapshot = {
  ...localSettings,
  node_id: "remote",
  display_name: "DevBox",
  config_revision: 2,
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
      servers: [
        {
          node_id: "remote",
          alias: "DevBox",
          endpoint_url: "ws://dev.test:9400/mesh",
          online: true,
          latency_ms: 12,
          daemon_version: "2",
          enabled_agents: [{ slot: "codex" }],
          reconnect_on_launch: true,
        },
      ],
      ssh_targets: [],
    },
    "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
      target_node_id === "remote" ? remoteSettings : localSettings,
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
  if (label.startsWith("Codex · ")) {
    openThreadInWorkspace(label);
    await act(async () => {});
    return;
  }
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: label }));
  });
}

function typeIn(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe("Wave 1A round-3 edge-case closures (P0-1, P0-2, P1-2A, P1-2B, P1-4)", () => {
  it("R3-1 [P0-1]: draft returned after empty reconnect replay is never deleted by a future same-text turn from another client", async () => {
    vi.useFakeTimers();
    const { replies, push, socket } = await mountApp([{ thread_id: "t1", last_seq: 1 }], {
      "thread.subscribe": [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "Ready" })],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = () => new Promise(() => {});

    typeIn("消息", "  again  ");
    await click("发送");

    // Disconnect with no prompt response, then reconnect with empty replay
    await act(async () => { socket.onclose!(); });
    replies["thread.subscribe"] = [];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    // Original draft has been restored
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");

    // Another client completes a different-text turn (seq 2..4)
    push("event.thread_event", {
      event: mkEvent("t1", 2, "turn-other-1", "turn_started", { started_at_ms: 1_700_000_000_020 }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 3, "turn-other-1", "user_message", { text: "different prompt" }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 4, "turn-other-1", "turn_completed", { final_text: "Other done" }),
    });

    // Wait 30s -> draft must remain intact
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");

    // Future independent turn from another client has the same trimmed text "again" (seq 5..6)
    push("event.thread_event", {
      event: mkEvent("t1", 5, "turn-other-2", "turn_started", { started_at_ms: 1_700_000_030_050 }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 6, "turn-other-2", "user_message", { text: "again" }),
    });

    // Restored draft MUST NOT be cleared by an unrelated future turn!
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");
  });

  it("R3-2 [P0-2]: intermediate turn_completed on paginated replay never clears baselineReplayUncertain or swallows draft after disconnect", async () => {
    vi.useFakeTimers();
    const firstPage: ThreadEvent[] = [
      mkEvent("t1", 1, "turn-old", "turn_started", { started_at_ms: 1_700_000_000_010 }),
      mkEvent("t1", 2, "turn-old", "user_message", { text: "old prompt" }),
    ];
    for (let seq = 3; seq <= 100; seq += 1) {
      firstPage.push(mkEvent("t1", seq, "turn-old", "assistant_delta", { text: `d${seq}` }));
    }

    let threadListCount = 0;
    let subCount = 0;
    const { calls, replies, push, socket } = await mountApp(
      [{ thread_id: "t1", last_seq: 100 }],
      {
        "thread.list": () => {
          threadListCount += 1;
          if (threadListCount === 1) {
            return [{
              thread_id: "t1",
              adapter: { slot: "codex" },
              origin_node_id: "local",
              workspace_path: "/example",
              last_seq: 100,
            }];
          }
          if (threadListCount === 2) {
            // Delayed refreshed thread.list during initial activation
            return new Promise(() => {});
          }
          // Reconnect thread.list reveals authoritative last_seq = 104
          return [{
            thread_id: "t1",
            adapter: { slot: "codex" },
            origin_node_id: "local",
            workspace_path: "/example",
            last_seq: 104,
          }];
        },
        "thread.subscribe": ({ after_seq }: { thread_id: string; after_seq: number }) => {
          subCount += 1;
          if (subCount === 1) return firstPage;
          const rest = [
            mkEvent("t1", 102, "turn-other", "turn_started", { started_at_ms: 1_700_000_001_020 }),
            mkEvent("t1", 103, "turn-other", "user_message", { text: "again" }),
            mkEvent("t1", 104, "turn-other", "turn_completed", { final_text: "Other finished" }),
          ];
          return rest.filter(e => e.seq > after_seq);
        },
      },
    );

    await click("Codex · t1");

    // Server pushes seq 101 turn_completed for old turn while other-client history seq 102..104 has not arrived yet
    push("event.thread_event", {
      event: mkEvent("t1", 101, "turn-old", "turn_completed", { final_text: "Old done" }),
    });

    replies["thread.prompt"] = () => new Promise(() => {});
    typeIn("消息", "  again  ");
    await click("发送");

    // Must have actually dispatched 1 thread.prompt
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);

    // Disconnect before prompt response, reconnect after 500ms with last_seq=104 and other client's seq 102..104
    await act(async () => { socket.onclose!(); });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });

    // After 10 seconds, unsent rawText "  again  " MUST still be restored in the composer (never swallowed)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");
  });

  it("R3-3 [P1-2A]: re-selecting current tab while cold switch is in node-retry phase cancels cold switch and prevents focus theft", async () => {
    let remoteSettingsCalls = 0;
    let resolveRemote2!: (v: unknown) => void;
    let resolveRemote4!: (v: unknown) => void;
    let resolveRemote5!: (v: unknown) => void;
    let resolveCSub!: (v: unknown) => void;

    const { calls, replies } = await mountApp(
      [
        { thread_id: "r", origin_node_id: "remote" },
        { thread_id: "l", origin_node_id: "local" },
        { thread_id: "c", origin_node_id: "remote" },
      ],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "r") {
            return [mkEvent("r", 1, "turn-r", "turn_completed", { final_text: "Remote R body" })];
          }
          if (thread_id === "l") {
            return [mkEvent("l", 1, "turn-l", "turn_completed", { final_text: "Local L body" })];
          }
          return new Promise(resolve => { resolveCSub = resolve; });
        },
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote") {
            remoteSettingsCalls += 1;
            if (remoteSettingsCalls === 1) return remoteSettings;
            if (remoteSettingsCalls === 2) return new Promise(resolve => { resolveRemote2 = resolve; });
            if (remoteSettingsCalls === 3) return remoteSettings;
            if (remoteSettingsCalls === 4) return new Promise(resolve => { resolveRemote4 = resolve; });
            if (remoteSettingsCalls === 5) return new Promise(resolve => { resolveRemote5 = resolve; });
            return remoteSettings;
          }
          return localSettings;
        },
      },
    );

    // 1. Warm remote r -> local l -> return to cached r (pauses remote settings #2)
    await click("Codex · r");
    expect(screen.getByText("Remote R body")).toBeTruthy();
    await click("Codex · l");
    expect(screen.getByText("Local L body")).toBeTruthy();
    await click("Codex · r");
    expect(remoteSettingsCalls).toBe(2);

    // 2. Cold-select c on same remote node (remote settings #3 returns immediately, c subscribe hangs)
    await click("Codex · c");
    expect(remoteSettingsCalls).toBe(3);

    // 3. Release #2 -> r's commit loses to #3 and triggers r retry #4 (hangs)
    await act(async () => {
      resolveRemote2(remoteSettings);
    });
    expect(remoteSettingsCalls).toBe(4);

    // 4. Release c subscribe -> c's commit loses to #4 and triggers c retry #5 (hangs)
    await act(async () => {
      resolveCSub([mkEvent("c", 1, "turn-c", "turn_completed", { final_text: "Remote C stolen body" })]);
    });
    expect(remoteSettingsCalls).toBe(5);

    // 5. Click current top tab for r -> must cancel c's pending cold switch during retry phase!
    const tabsNav = screen.getByRole("navigation", { name: "会话标签" });
    const rTab = within(tabsNav).getByRole("button", { name: /^Codex · r/ });
    await act(async () => {
      fireEvent.click(rTab);
    });

    // 6. Release #5 then #4 -> focus MUST stay on r, NOT be stolen by c!
    await act(async () => {
      resolveRemote5(remoteSettings);
    });
    await act(async () => {
      resolveRemote4(remoteSettings);
    });

    expect(screen.getByText("Remote R body")).toBeTruthy();
    expect(screen.queryByText("Remote C stolen body")).toBeNull();
    expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "c" } });

    // r must remain cleanly usable on remote node
    expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("remote");
    replies["thread.prompt"] = "turn-r-after-cancel";
    typeIn("消息", "Stay on r");
    await click("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "r", text: "Stay on r", permission_mode: "ask" },
    });
  });

  it("R3-4 [P1-2B]: rejecting stale t2 queue_list after switching back to t1 never pollutes global alert", async () => {
    let resolveT2Queue!: (v: unknown) => void;

    await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            return [mkEvent("t1", 1, "turn-1", "turn_completed", { final_text: "T1 body" })];
          }
          return [mkEvent("t2", 1, "turn-2", "turn_completed", { final_text: "T2 body" })];
        },
        "thread.queue_list": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t2") {
            return new Promise(resolve => { resolveT2Queue = resolve; });
          }
          return { thread_id, items: [] };
        },
      },
    );

    // Open t1 -> cold-open t2 (subscribe completes and T2 body is visible, only t2 queue_list hangs)
    await click("Codex · t1");
    expect(screen.getByText("T1 body")).toBeTruthy();
    await click("Codex · t2");
    expect(screen.getByText("T2 body")).toBeTruthy();

    // Switch back to t1 and confirm T1 body is visible
    await click("Codex · t1");
    expect(screen.getByText("T1 body")).toBeTruthy();

    // Now reject stale t2 queue_list -> MUST NOT surface "stale t2 queue" alert on t1!
    await act(async () => {
      resolveT2Queue(new Error("stale t2 queue"));
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("T1 body")).toBeTruthy();
  });

  it("R3-5 [P1-4]: tail replay delayed past 1200ms keeps stale-running queue_enqueue blocked while allowing typing until authoritative state arrives", async () => {
    vi.useFakeTimers();
    let t1SubCount = 0;
    let threadListCount = 0;
    let resolveDelayedThreadList!: (v: unknown) => void;
    const page1Deltas: ThreadEvent[] = [];
    for (let seq = 2; seq <= 101; seq += 1) {
      page1Deltas.push(mkEvent("t1", seq, "turn-old", "assistant_delta", { text: "x" }));
    }

    const { calls, replies, push } = await mountApp(
      [{ thread_id: "t1", last_seq: 1 }, { thread_id: "t2", last_seq: 1 }],
      {
        "thread.list": () => {
          threadListCount += 1;
          if (threadListCount === 1) {
            return [
              { thread_id: "t1", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 1 },
              { thread_id: "t2", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 1 },
            ];
          }
          // Delay refreshed thread.list past 1200ms
          return new Promise(resolve => { resolveDelayedThreadList = resolve; });
        },
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            t1SubCount += 1;
            if (t1SubCount === 1) {
              return [mkEvent("t1", 1, "turn-old", "user_message", { text: "Running turn" })];
            }
            return page1Deltas;
          }
          return [mkEvent("t2", 1, "turn-t2", "turn_completed", { final_text: "T2" })];
        },
        "thread.queue_enqueue": () => ({
          item: {
            queue_id: "q-stale",
            thread_id: "t1",
            position: 1,
            text: "fresh",
            frozen_config: { agent_slot: "codex", permission_mode: "ask" },
            attachments: [],
            status: "queued",
            created_at_ms: 100,
            updated_at_ms: 100,
          },
        }),
      },
    );

    // 1. Cache t1 with seq 1 user_message -> switch to t2 -> return to t1 (receives 100 assistant_delta seq 2..101)
    await click("Codex · t1");
    await click("Codex · t2");
    await click("Running turn");

    // 2. Type "fresh" while delayed thread.list & seq 102 turn_completed haven't arrived, then advance 1201ms
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    typeIn("消息", "fresh");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_201);
    });

    // 3. Submit button MUST remain disabled (must NOT mis-enqueue as stale running!)
    const form = textarea.closest("form")!;
    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn).toBeTruthy();
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      fireEvent.click(submitBtn);
      fireEvent.submit(form);
    });
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(textarea.value).toBe("fresh");

    // 4. Once trailing turn_completed (and refreshed thread.list) arrive, submit unlocks and sends prompt (0 queue_enqueue)
    push("event.thread_event", {
      event: mkEvent("t1", 102, "turn-old", "turn_completed", { final_text: "Old done" }),
    });
    await act(async () => {
      resolveDelayedThreadList([
        { thread_id: "t1", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 102, status: "idle" },
        { thread_id: "t2", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 1, status: "idle" },
      ]);
    });

    replies["thread.prompt"] = "turn-fresh";
    const sendBtn = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);
    await click("发送");
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t1", text: "fresh", permission_mode: "ask" },
    });
  });

  it("R3-1b [P0-1]: disarming an inferredTurnId after different-text turn prevents future same-text turns from clearing the draft", async () => {
    vi.useFakeTimers();
    const { replies, push, socket } = await mountApp([{ thread_id: "t1", last_seq: 1 }], {
      "thread.subscribe": [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "Ready" })],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = () => new Promise(() => {});

    typeIn("消息", "  again  ");
    await click("发送");

    // Disconnect; reconnect returns another client's pending turn_started (no user_message yet)
    await act(async () => { socket.onclose!(); });
    replies["thread.subscribe"] = [
      mkEvent("t1", 2, "turn-other-1", "turn_started", { started_at_ms: 1_700_000_000_020 }),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });

    // Timeout auto-restores draft (bound only to inferredTurnId="turn-other-1")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");

    // turn-other-1 turns out to be a different-text turn and completes -> disarms auto-retract
    push("event.thread_event", {
      event: mkEvent("t1", 3, "turn-other-1", "user_message", { text: "other prompt" }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 4, "turn-other-1", "turn_completed", { final_text: "Other done" }),
    });

    // Later unrelated turn has the same text "again" -> draft MUST still be preserved
    push("event.thread_event", {
      event: mkEvent("t1", 5, "turn-other-2", "turn_started", { started_at_ms: 1_700_000_010_050 }),
    });
    push("event.thread_event", {
      event: mkEvent("t1", 6, "turn-other-2", "user_message", { text: "again" }),
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");
  });

  it("R3-5b [P1-4]: once delayed authoritative thread.list confirms thread is genuinely caught up and still running, queue_enqueue unlocks", async () => {
    vi.useFakeTimers();
    let t1SubCount = 0;
    let threadListCount = 0;
    let resolveDelayedThreadList!: (v: unknown) => void;
    const page1Deltas: ThreadEvent[] = [];
    for (let seq = 2; seq <= 101; seq += 1) {
      page1Deltas.push(mkEvent("t1", seq, "turn-old", "assistant_delta", { text: "x" }));
    }

    const { calls } = await mountApp(
      [{ thread_id: "t1", last_seq: 1 }, { thread_id: "t2", last_seq: 1 }],
      {
        "thread.list": () => {
          threadListCount += 1;
          if (threadListCount === 1) {
            return [
              { thread_id: "t1", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 1 },
              { thread_id: "t2", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 1 },
            ];
          }
          return new Promise(resolve => { resolveDelayedThreadList = resolve; });
        },
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            t1SubCount += 1;
            if (t1SubCount === 1) {
              return [mkEvent("t1", 1, "turn-old", "user_message", { text: "Still running" })];
            }
            return page1Deltas;
          }
          return [mkEvent("t2", 1, "turn-t2", "turn_completed", { final_text: "T2" })];
        },
        "thread.queue_enqueue": () => ({
          item: {
            queue_id: "q-real",
            thread_id: "t1",
            position: 1,
            text: "queued after confirm",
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
    await click("Codex · t2");
    await click("Still running");

    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    typeIn("消息", "queued after confirm");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_201);
    });

    const form = textarea.closest("form")!;
    const submitBtn = form.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Delayed authoritative thread.list arrives confirming last_seq=101 (truly caught up and still running)
    await act(async () => {
      resolveDelayedThreadList([
        { thread_id: "t1", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 101, status: "running" },
        { thread_id: "t2", adapter: { slot: "codex" }, origin_node_id: "local", workspace_path: "/example", last_seq: 1, status: "idle" },
      ]);
    });

    expect(submitBtn.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(submitBtn);
    });
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(1);
  });
});

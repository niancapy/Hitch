import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ProjectMount,
  ProjectSummary,
  ThreadEvent,
  WorkerProfile,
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
  threads: Array<{ thread_id: string; origin_node_id?: string }> = [{ thread_id: "t1" }],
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

function timelineUserBubbles(text?: string) {
  const nodes = Array.from(document.querySelectorAll(".timeline-stream p.message.user"));
  return text === undefined ? nodes : nodes.filter(node => node.textContent === text);
}

describe("Wave 1A blind review fixes (1 P0 + 6 P1 in web)", () => {
  it("Fix-1a [P0]: stale replay of identical text from another client never swallows unsent draft with whitespace", async () => {
    vi.useFakeTimers();
    let resolveSlowSub!: (v: unknown) => void;
    let t1SubCalls = 0;

    const { calls, replies, socket } = await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
        "thread.subscribe": ({ thread_id, after_seq }: { thread_id: string; after_seq: number }) => {
          if (thread_id === "t1") {
            t1SubCalls += 1;
            if (t1SubCalls === 1) {
              return [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "Init" })];
            }
            if (t1SubCalls === 2) {
              return new Promise(resolve => { resolveSlowSub = resolve; });
            }
            return after_seq >= 4 ? [] : [];
          }
          return [mkEvent("t2", 1, "turn-t2", "turn_completed", { final_text: "T2" })];
        },
      },
    );

    await click("Codex · t1");
    await click("Codex · t2");

    // Switch back to cached t1 while replay is stalled
    await click("Codex · t1");
    replies["thread.prompt"] = () => new Promise(() => {});

    typeIn("消息", "  again  ");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    });

    // While replay is unconfirmed, prompt MUST NOT have been dispatched prematurely
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(0);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");

    // Release seq 2-4 from another client finishing "again"
    await act(async () => {
      resolveSlowSub([
        mkEvent("t1", 2, "turn-other", "user_message", { text: "again" }),
        mkEvent("t1", 3, "turn-other", "assistant_delta", { text: "other reply" }),
        mkEvent("t1", 4, "turn-other", "turn_completed", {}),
      ]);
    });

    // Now submit our "  again  " against reliable baselineSeq = 4, leave RPC unanswered, then drop & reconnect
    await click("发送");
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(1);
    expect(timelineUserBubbles("again")).toHaveLength(2);

    await act(async () => { socket.onclose!(); });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });

    // Historical "again" stays (1 bubble), our lost "  again  " is returned losslessly with whitespace!
    expect(timelineUserBubbles("again")).toHaveLength(1);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");
  });

  it("Fix-1b [P0]: known turn_id optimistic bubble only reconciles by exact turn_id and never by identical text from another turn", async () => {
    const { replies, push } = await mountApp([{ thread_id: "t1" }], {
      "thread.subscribe": [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "Ready" })],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = "second";

    typeIn("消息", "again");
    await click("发送");
    expect(timelineUserBubbles("again")).toHaveLength(1);

    // Push identical-text user_message from a DIFFERENT turn_id ("another")
    push("event.thread_event", {
      event: mkEvent("t1", 2, "another", "user_message", { text: "again" }),
    });

    // Must show BOTH bubbles (turn "another" + optimistic turn "second"), never collapse to 1!
    expect(timelineUserBubbles("again")).toHaveLength(2);

    // Once our turn "second" arrives, reconciles cleanly and still shows 2 bubbles with 0 optimistic items
    push("event.thread_event", {
      event: mkEvent("t1", 3, "second", "user_message", { text: "again" }),
    });
    expect(timelineUserBubbles("again")).toHaveLength(2);
    expect(document.querySelectorAll(".timeline-stream [data-optimistic-id]")).toHaveLength(0);

    // Finish turn "second" so t1 returns to idle before testing the in-flight race
    push("event.thread_event", {
      event: mkEvent("t1", 4, "second", "turn_completed", { final_text: "Done" }),
    });

    // Also verify in-flight prompt (turn_id not yet returned) is NOT destroyed by another turn's identical text
    let resolveInFlight!: (v: unknown) => void;
    replies["thread.prompt"] = () => new Promise(resolve => { resolveInFlight = resolve; });
    typeIn("消息", "race-same");
    await click("发送");
    expect(timelineUserBubbles("race-same")).toHaveLength(1);

    push("event.thread_event", {
      event: mkEvent("t1", 5, "turn-remote-race", "user_message", { text: "race-same" }),
    });
    await act(async () => {
      resolveInFlight("turn-mine-race");
    });
    // Because in-flight optimistic item was preserved until turn_id settled, BOTH bubbles now appear!
    expect(timelineUserBubbles("race-same")).toHaveLength(2);
  });

  it("Fix-2 [P1]: cold thread switch blocks sending to old thread and partial subscribe failure keeps old node/thread unlocked", async () => {
    let resolveRemoteSub!: (v: unknown) => void;
    let resolveRemoteSettings!: (v: unknown) => void;

    const { calls, replies } = await mountApp(
      [
        { thread_id: "t1", origin_node_id: "local" },
        { thread_id: "t-remote", origin_node_id: "remote" },
      ],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            return [mkEvent("t1", 1, "turn-1", "turn_completed", { final_text: "Local T1 history" })];
          }
          return new Promise(resolve => { resolveRemoteSub = resolve; });
        },
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote") {
            return new Promise(resolve => { resolveRemoteSettings = resolve; });
          }
          return localSettings;
        },
      },
    );

    await click("Codex · t1");
    expect(screen.getByText("Local T1 history")).toBeTruthy();

    // Start cold switch to uncached remote thread
    await click("Codex · t-remote");

    // Attempt to type & submit while cold switch is in flight -> MUST NOT send thread.prompt to t1!
    replies["thread.prompt"] = "turn-bad";
    typeIn("消息", "Should not go to t1");
    await act(async () => {
      const form = screen.getByLabelText("消息").closest("form")!;
      fireEvent.submit(form);
    });
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(0);

    // Now let remote settings succeed FIRST, then subscribe REJECT
    await act(async () => {
      resolveRemoteSettings(remoteSettings);
    });
    await act(async () => {
      resolveRemoteSub(new Error("Remote subscribe denied"));
    });

    // History still shows t1, device MUST remain "local" (not half-switched to "remote"), and composer MUST NOT be locked!
    expect(screen.getByText("Local T1 history")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("local");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain("Remote subscribe denied");

    // And submitting now on t1 works normally!
    await click("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t1", text: "Should not go to t1", permission_mode: "read_only" },
    });
  });

  it("Fix-3a [P1]: closing background tab t2 during slow cached-thread subscribe on t1 never unsubscribes active t1", async () => {
    let resolveSlowSubT1!: (v: unknown) => void;
    let t1Subs = 0;

    const { calls, push } = await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            t1Subs += 1;
            if (t1Subs === 1) {
              return [mkEvent("t1", 1, "turn-1", "turn_completed", { final_text: "T1 warm" })];
            }
            return new Promise(resolve => { resolveSlowSubT1 = resolve; });
          }
          return [mkEvent("t2", 1, "turn-2", "turn_completed", { final_text: "T2 warm" })];
        },
      },
    );

    await click("Codex · t1");
    await click("Codex · t2");
    await click("Codex · t1");

    const unsubBeforeClose = calls.filter(
      c => c.method === "thread.unsubscribe" && (c.params as { thread_id: string }).thread_id === "t1",
    ).length;

    // Close background tab t2 while t1 subscribe is paused
    await click("关闭 Chat Worker · Codex · t2");

    // Release slow subscribe for t1
    await act(async () => {
      resolveSlowSubT1([]);
    });

    // t1 MUST NOT have been unsubscribed!
    const unsubAfterClose = calls.filter(
      c => c.method === "thread.unsubscribe" && (c.params as { thread_id: string }).thread_id === "t1",
    ).length;
    expect(unsubAfterClose).toBe(unsubBeforeClose);

    // Subsequent live pushes on t1 continue to render!
    push("event.thread_event", {
      event: mkEvent("t1", 2, "turn-live", "assistant_delta", { text: "Still subscribed live push" }),
    });
    expect(screen.getByText("Still subscribed live push")).toBeTruthy();
  });

  it("Fix-3b [P1]: disconnect during slow replay on active cached thread auto-resubscribes on reconnect and delivers pushes", async () => {
    vi.useFakeTimers();
    let t1Subs = 0;

    const { calls, push, socket } = await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            t1Subs += 1;
            if (t1Subs === 1) {
              return [mkEvent("t1", 1, "turn-1", "turn_completed", { final_text: "T1 warm" })];
            }
            if (t1Subs === 2) {
              // Slow replay that will get interrupted by disconnect
              return new Promise(() => {});
            }
            // Post-reconnect resubscribe succeeds
            return [];
          }
          return [mkEvent("t2", 1, "turn-2", "turn_completed", { final_text: "T2 warm" })];
        },
      },
    );

    await click("Codex · t1");
    await click("Codex · t2");
    await click("Codex · t1");

    const subsBeforeDrop = calls.filter(
      c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "t1",
    ).length;

    // Disconnect during slow replay, then reconnect
    await act(async () => { socket.onclose!(); });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });

    // MUST have re-subscribed to t1 after reconnect!
    const subsAfterReconnect = calls.filter(
      c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "t1",
    ).length;
    expect(subsAfterReconnect).toBeGreaterThan(subsBeforeDrop);

    // Live push on t1 MUST arrive after reconnect!
    push("event.thread_event", {
      event: mkEvent("t1", 2, "turn-post", "user_message", { text: "Delivered after reconnect" }),
    });
    expect(timelineUserBubbles("Delivered after reconnect")).toHaveLength(1);
  });

  it("Fix-4 [P1]: cached stale running state blocks enqueue until replay confirms actual idle state, then sends thread.prompt", async () => {
    let resolveSlowSubT1!: (v: unknown) => void;
    let t1Subs = 0;

    const { calls, replies } = await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            t1Subs += 1;
            if (t1Subs === 1) {
              // Cached as running (user_message without turn_completed)
              return [mkEvent("t1", 1, "turn-old", "user_message", { text: "Old running turn" })];
            }
            return new Promise(resolve => { resolveSlowSubT1 = resolve; });
          }
          return [mkEvent("t2", 1, "turn-t2", "turn_completed", { final_text: "T2" })];
        },
        "thread.queue_enqueue": () => ({
          item: {
            queue_id: "q-bad",
            thread_id: "t1",
            position: 1,
            text: "New prompt",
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

    // Return to cached t1 while replay is pending (title updated to first user_message)
    await click("Old running turn");
    // Cached history renders at 0ms and textarea is still typable
    expect(timelineUserBubbles("Old running turn")).toHaveLength(1);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).disabled).toBe(false);

    typeIn("消息", "New prompt");
    // Submitting BEFORE replay confirms MUST NOT call thread.queue_enqueue or thread.prompt
    await act(async () => {
      const form = screen.getByLabelText("消息").closest("form")!;
      fireEvent.submit(form);
    });
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(0);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("New prompt");

    // Replay returns turn_completed -> thread is actually idle!
    await act(async () => {
      resolveSlowSubT1([
        mkEvent("t1", 2, "turn-old", "turn_completed", { final_text: "Old finished" }),
      ]);
    });

    replies["thread.prompt"] = "turn-fresh";
    await click("发送");
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t1", text: "New prompt", permission_mode: "read_only" },
    });
  });

  it("Fix-5 [P1]: large 131072-char message whose user_message arrives in post-subscribe notification frame is never falsely bounced back to draft", async () => {
    vi.useFakeTimers();
    const hugeText = "X".repeat(131_072);

    const { replies, push, socket } = await mountApp([{ thread_id: "t1" }], {
      "thread.subscribe": [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "Ready" })],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = () => new Promise(() => {});
    typeIn("消息", hugeText);
    await click("发送");
    expect(timelineUserBubbles(hugeText)).toHaveLength(1);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

    await act(async () => { socket.onclose!(); });

    // On reconnect, initial thread.subscribe RPC reply ONLY contains turn_started (user_message exceeded ~127 KiB cap)
    replies["thread.subscribe"] = [
      mkEvent("t1", 2, "turn-huge", "turn_started", { started_at_ms: 1_700_000_000_020 }),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });

    // Must NOT have bounced the 131,072-char text back into the draft box yet!
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

    // Immediately following notification frame delivers the huge user_message
    push("event.thread_event", {
      event: mkEvent("t1", 3, "turn-huge", "user_message", { text: hugeText }),
    });

    // Advance past any quiet timer to verify it never bounces back later either
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(timelineUserBubbles(hugeText)).toHaveLength(1);
    expect(document.querySelectorAll(".timeline-stream [data-optimistic-id]")).toHaveLength(0);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

    // Complete turn-huge so t1 returns to idle before testing a genuinely lost huge message
    push("event.thread_event", {
      event: mkEvent("t1", 4, "turn-huge", "turn_completed", { final_text: "Received huge" }),
    });

    // Also verify a genuinely lost 131,072-char message IS safely returned after the quiet boundary elapses
    const hugeLost = "Y".repeat(131_072);
    replies["thread.prompt"] = () => new Promise(() => {});
    typeIn("消息", hugeLost);
    await click("发送");
    await act(async () => { socket.onclose!(); });
    replies["thread.subscribe"] = [];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    // Still waiting during quiet window
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    expect(timelineUserBubbles(hugeLost)).toHaveLength(0);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(hugeLost);
  });

  it("Fix-6 [P1]: normal reconciliation never produces a [2, 1] duplicate user bubble DOM flash during render/scroll effect", async () => {
    const { replies, push } = await mountApp([{ thread_id: "t1" }], {
      "thread.subscribe": [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "Ready" })],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = "turn-no-flash";

    typeIn("消息", "Zero flash bubble");
    await click("发送");
    expect(timelineUserBubbles("Zero flash bubble")).toHaveLength(1);

    // Observe DOM bubble count at the exact moment scrollHeight is read in App's post-render scroll useEffect
    const observedBubbleCounts: number[] = [];
    const historyEl = document.querySelector(".history") as HTMLDivElement;
    const origScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");
    Object.defineProperty(historyEl, "scrollHeight", {
      configurable: true,
      get() {
        observedBubbleCounts.push(timelineUserBubbles("Zero flash bubble").length);
        return origScrollHeight?.get ? origScrollHeight.get.call(this) : 100;
      },
    });

    push("event.thread_event", {
      event: mkEvent("t1", 2, "turn-no-flash", "user_message", { text: "Zero flash bubble" }),
    });

    expect(observedBubbleCounts.length).toBeGreaterThan(0);
    expect(observedBubbleCounts.every(count => count === 1)).toBe(true);
    expect(timelineUserBubbles("Zero flash bubble")).toHaveLength(1);
  });

  it("Fix-7 [P1]: slow empty project.list, mount.list and profile.list snapshots never overwrite locally saved items", async () => {
    let resolveProjectList!: (v: ProjectSummary[]) => void;
    let resolveMountList!: (v: ProjectMount[]) => void;
    let resolveProfileList!: (v: WorkerProfile[]) => void;

    const savedProject = {
      project_id: "proj-core",
      name: "Core Mesh",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      last_hlc_key: "0000000000001000-0001-local",
    };
    const savedMount: ProjectMount = {
      mount_id: "mnt-core",
      project_id: "proj-core",
      node_id: "local",
      role: "primary-dev",
      local_path: "/repo/core-mesh",
      strategy_kind: "git_worktree",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "0000000000001001-0001-local",
    };
    const savedProfile: WorkerProfile = {
      profile_id: "prof-coder",
      name: "Core Coder",
      description: "Core coder profile",
      primary_adapter: { slot: "codex" },
      default_node_id: "local",
      default_model: null,
      default_effort: null,
      system_prompt_prefix: null,
      max_turn_budget_usd: null,
      updated_at_ms: 1_700_000_000_000,
      fallback_chain: [],
    };

    const { replies } = await mountApp([{ thread_id: "t1" }], {
      "project.list": () => new Promise<ProjectSummary[]>(resolve => { resolveProjectList = resolve; }),
      "mount.list": () => new Promise<ProjectMount[]>(resolve => { resolveMountList = resolve; }),
      "profile.list": () => new Promise<WorkerProfile[]>(resolve => { resolveProfileList = resolve; }),
      "project.upsert": () => savedProject,
      "mount.upsert": () => savedMount,
      "profile.upsert": () => savedProfile,
    });

    // 1. Open Board and save Project + Mount while project.list & mount.list are still hanging
    await click("看板");
    await click("新建工程");
    typeIn("工程名称", "Core Mesh");
    await click("保存工程");
    expect(screen.getAllByText(/Core Mesh/).length).toBeGreaterThan(0);

    await click("添加挂载点");
    typeIn("本机路径", "/repo/core-mesh");
    await click("保存挂载点");
    expect(screen.getByText("/repo/core-mesh")).toBeTruthy();

    // 2. Open Settings -> Profiles and save Profile while profile.list is still hanging
    await click("设备设置");
    await click("Worker Profiles");
    await click("新建工种");
    typeIn("工种名称", "Core Coder");
    await click("保存工种");
    expect(screen.getAllByText("Core Coder").length).toBeGreaterThan(0);

    // 3. Now resolve the slow stale empty snapshots!
    await act(async () => {
      resolveProjectList([]);
      resolveMountList([]);
      resolveProfileList([]);
    });

    // Saved profile MUST survive slow empty profile.list
    expect(screen.getAllByText("Core Coder").length).toBeGreaterThan(0);

    // Switch back to Board: saved project & mount MUST survive slow empty project.list & mount.list
    await click("看板");
    expect(screen.getAllByText(/Core Mesh/).length).toBeGreaterThan(0);
    expect(screen.getByText("/repo/core-mesh")).toBeTruthy();
    void replies;
  });
});

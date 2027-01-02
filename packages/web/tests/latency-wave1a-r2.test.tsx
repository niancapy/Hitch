import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ThreadEvent,
} from "@hitch/protocol";
import { App } from "../src/App";
import { openThreadInWorkspace } from "./testHelpers";
import {
  reconcileOptimisticWithEvents,
  type OptimisticUserMessage,
} from "../src/optimisticMessages";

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

function timelineUserBubbles(text?: string) {
  const nodes = Array.from(document.querySelectorAll(".timeline-stream p.message.user"));
  return text === undefined ? nodes : nodes.filter(node => node.textContent === text);
}

describe("Wave 1A round-2 Codex probes (P0 + P1-2..P1-5)", () => {
  it("Probe 1 [P0-A]: paginated same-text history from another client never swallows unsent draft with whitespace", async () => {
    vi.useFakeTimers();
    const firstPage: ThreadEvent[] = [];
    for (let seq = 1; seq <= 99; seq += 1) {
      firstPage.push(mkEvent("t1", seq, "turn-hist", "assistant_delta", { text: `p${seq}` }));
    }
    firstPage.push(mkEvent("t1", 100, "turn-hist", "turn_completed", { final_text: "Page 1 done" }));

    const secondPage: ThreadEvent[] = [
      mkEvent("t1", 101, "turn-other", "turn_started", { started_at_ms: 1_700_000_001_010 }),
      mkEvent("t1", 102, "turn-other", "user_message", { text: "again" }),
      mkEvent("t1", 103, "turn-other", "turn_completed", { final_text: "Other finished" }),
    ];

    let subCall = 0;
    const { replies, socket } = await mountApp([{ thread_id: "t1" }], {
      "thread.subscribe": ({ after_seq }: { thread_id: string; after_seq: number }) => {
        subCall += 1;
        if (subCall === 1) return firstPage;
        return secondPage.filter(e => e.seq > after_seq);
      },
    });

    await click("Codex · t1");
    replies["thread.prompt"] = () => new Promise(() => {});

    // Attempt to send "  again  " BEFORE page 2 (seq 101..103) arrives
    typeIn("消息", "  again  ");
    await act(async () => {
      const form = screen.getByLabelText("消息").closest("form")!;
      fireEvent.submit(form);
    });

    // Drop connection and reconnect with page 2 arriving
    await act(async () => { socket.onclose!(); });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_500);
    });

    // Unsent rawText "  again  " MUST NEVER be swallowed!
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  again  ");

    // Also verify fallback-unlocked uncertain baseline still refuses text-only destruction of rawText
    const uncertainItem: OptimisticUserMessage = {
      id: "opt-uncertain-page",
      submitSeq: 99,
      bucketKey: "t1",
      text: "again",
      rawText: "  again  ",
      createdAtMs: 1_700_000_001_000,
      baseSeqWatermark: 100,
      inFlight: false,
      uncertainDisconnect: true,
      baselineReplayUncertain: true,
      navEpoch: 1,
    };
    const reconciled = reconcileOptimisticWithEvents([uncertainItem], { t1: secondPage });
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]!.rawText).toBe("  again  ");
  });

  it("Probe 2 [P0-B]: unrelated rollback of older turn never swallows unsent unknown-turn or different-turn draft", async () => {
    vi.useFakeTimers();
    const { replies, socket } = await mountApp([{ thread_id: "t1" }], {
      "thread.subscribe": [
        mkEvent("t1", 1, "turn-old", "turn_started", { started_at_ms: 1_700_000_000_010 }),
        mkEvent("t1", 2, "turn-old", "user_message", { text: "old msg" }),
        mkEvent("t1", 3, "turn-old", "turn_completed", { final_text: "old done" }),
      ],
    });

    await click("Codex · t1");
    replies["thread.prompt"] = () => new Promise(() => {});

    typeIn("消息", "  must survive rollback  ");
    await click("发送");
    expect(timelineUserBubbles("must survive rollback")).toHaveLength(1);

    await act(async () => { socket.onclose!(); });

    // Reconnect replays an unrelated rollback of turn-old (seq_before_turn = 0 <= watermark 3)
    replies["thread.subscribe"] = [
      mkEvent("t1", 4, "turn-old", "rolled_back", {
        kind: "rolled_back",
        rolled_back_to_turn_id: "turn-old",
        seq_before_turn: 0,
      }),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("  must survive rollback  ");

    // Also verify unit-level invariant: known different turnId MUST NOT be cancelled by rollback of turn-old
    const knownItem: OptimisticUserMessage = {
      id: "opt-known",
      submitSeq: 2,
      bucketKey: "t1",
      text: "new turn text",
      rawText: "new turn text",
      createdAtMs: 1_700_000_001_000,
      baseSeqWatermark: 3,
      turnId: "turn-new",
      inFlight: false,
      navEpoch: 1,
    };
    const afterKnown = reconcileOptimisticWithEvents([knownItem], {
      t1: [
        mkEvent("t1", 4, "turn-old", "rolled_back", {
          kind: "rolled_back",
          rolled_back_to_turn_id: "turn-old",
          seq_before_turn: 0,
        }),
      ],
    });
    expect(afterKnown).toHaveLength(1);
    expect(afterKnown[0]!.id).toBe("opt-known");
  });

  it("Probe 3 [P1-2A]: re-selecting current tab cancels pending cold switch so delayed t2 cannot steal focus", async () => {
    let resolveT2Sub!: (v: unknown) => void;

    const { calls, replies } = await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            return [mkEvent("t1", 1, "turn-1", "turn_completed", { final_text: "T1 active body" })];
          }
          return new Promise(resolve => { resolveT2Sub = resolve; });
        },
      },
    );

    await click("Codex · t1");
    expect(screen.getByText("T1 active body")).toBeTruthy();

    // Start cold switch to t2 (subscribe hangs)
    await click("Codex · t2");

    // Click the top session tab for current t1!
    const tabsNav = screen.getByRole("navigation", { name: "会话标签" });
    const t1Tab = within(tabsNav).getByRole("button", { name: /^Codex · t1/ });
    await act(async () => {
      fireEvent.click(t1Tab);
    });

    // Release delayed t2 subscribe
    await act(async () => {
      resolveT2Sub([mkEvent("t2", 1, "turn-2", "turn_completed", { final_text: "T2 stolen body" })]);
    });

    // Focus MUST stay on t1, NOT switch to t2, and composer submit lock MUST be released!
    expect(screen.getByText("T1 active body")).toBeTruthy();
    expect(screen.queryByText("T2 stolen body")).toBeNull();

    replies["thread.prompt"] = "turn-t1-after";
    typeIn("消息", "Send to t1");
    await click("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t1", text: "Send to t1", permission_mode: "ask" },
    });
  });

  it("Probe 4 [P1-2B]: failed cold switch during cached cross-node switch never leaves remote thread half-switched and locked", async () => {
    let resolveRemoteSettings!: (v: unknown) => void;
    let resolveCSub!: (v: unknown) => void;
    let remoteSettingsCount = 0;

    const { calls, replies } = await mountApp(
      [
        { thread_id: "r", origin_node_id: "remote" },
        { thread_id: "l", origin_node_id: "local" },
        { thread_id: "c", origin_node_id: "local" },
      ],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "r") {
            return [mkEvent("r", 1, "turn-r", "turn_completed", { final_text: "Remote R cached" })];
          }
          if (thread_id === "l") {
            return [mkEvent("l", 1, "turn-l", "turn_completed", { final_text: "Local L cached" })];
          }
          return new Promise(resolve => { resolveCSub = resolve; });
        },
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote") {
            remoteSettingsCount += 1;
            if (remoteSettingsCount === 1) return remoteSettings;
            return new Promise(resolve => { resolveRemoteSettings = resolve; });
          }
          return localSettings;
        },
      },
    );

    // Warm remote r -> switch to local l -> switch back to cached r (delay remote settings)
    await click("Codex · r");
    expect(screen.getByText("Remote R cached")).toBeTruthy();
    await click("Codex · l");
    expect(screen.getByText("Local L cached")).toBeTruthy();
    await click("Codex · r");

    // Cold switch to local c and fail its subscribe
    await click("Codex · c");
    await act(async () => {
      resolveCSub(new Error("cold switch failed"));
    });

    // Release delayed remote settings for r
    await act(async () => {
      resolveRemoteSettings(remoteSettings);
    });

    // Must be cleanly on r with target device "remote" and composer unlocked!
    expect(screen.getByText("Remote R cached")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("remote");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).disabled).toBe(false);

    replies["thread.prompt"] = "turn-r-ok";
    typeIn("消息", "Works on remote");
    await click("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "r", text: "Works on remote", permission_mode: "ask" },
    });
  });

  it("Probe 5 [P1-2C]: stale queue_list rejection from cancelled cold switch never pollutes current thread alert", async () => {
    let resolveT2Queue!: (v: unknown) => void;
    let resolveT2Sub!: (v: unknown) => void;

    await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            return [mkEvent("t1", 1, "turn-1", "turn_completed", { final_text: "T1 body" })];
          }
          return new Promise(resolve => { resolveT2Sub = resolve; });
        },
        "thread.queue_list": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t2") {
            return new Promise(resolve => { resolveT2Queue = resolve; });
          }
          return { thread_id, items: [] };
        },
      },
    );

    await click("Codex · t1");
    await click("Codex · t2");

    // Re-select t1 from sidebar while t2's subscribe & queue_list are hanging
    await click("Codex · t1");

    // Now reject stale t2 queue_list and resolve stale t2 subscribe
    await act(async () => {
      resolveT2Queue(new Error("stale queue failed"));
      resolveT2Sub([]);
    });

    // Current t1 MUST NOT show stale queue error alert!
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByText("T1 body")).toBeTruthy();
  });

  it("Probe 6 [P1-3]: reconnect during paused cached cross-node switch never lets stale local refresh overwrite remote node and lock composer", async () => {
    vi.useFakeTimers();
    let rSubCount = 0;
    let rSettingsCount = 0;
    let pauseRemote = false;

    const { calls, replies, socket } = await mountApp(
      [
        { thread_id: "r", origin_node_id: "remote" },
        { thread_id: "l", origin_node_id: "local" },
      ],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "r") {
            rSubCount += 1;
            if (rSubCount === 1) {
              return [mkEvent("r", 1, "turn-r", "turn_completed", { final_text: "Remote R body" })];
            }
            if (pauseRemote) return new Promise(() => {});
            return [];
          }
          return [mkEvent("l", 1, "turn-l", "turn_completed", { final_text: "Local L body" })];
        },
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote") {
            rSettingsCount += 1;
            if (rSettingsCount > 1 && pauseRemote) return new Promise(() => {});
            return remoteSettings;
          }
          return localSettings;
        },
      },
    );

    // Warm remote r -> switch to local l -> switch back to cached r with paused RPCs
    await click("Codex · r");
    await click("Codex · l");
    pauseRemote = true;
    await click("Codex · r");

    // Disconnect for 500ms, then reconnect with all RPCs succeeding
    const settingsCountBeforeReconnect = calls.filter(c => c.method === "node.settings_get").length;
    await act(async () => { socket.onclose!(); });
    pauseRemote = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    // Flush microtasks for fetch("/health") + node loads
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    // Post-reconnect node.settings_get calls MUST target remote (never overwrite with stale local!)
    const postReconnectTargets = calls
      .filter(c => c.method === "node.settings_get")
      .slice(settingsCountBeforeReconnect)
      .map(c => (c.params as { target_node_id: string }).target_node_id);
    expect(postReconnectTargets.length).toBeGreaterThan(0);
    expect(postReconnectTargets.every(id => id === "remote")).toBe(true);

    // Must end on r tab + remote node + unlocked composer!
    expect(screen.getByText("Remote R body")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("remote");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).disabled).toBe(false);

    replies["thread.prompt"] = "turn-r-reconnected";
    typeIn("消息", "After reconnect on remote");
    await click("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "r", text: "After reconnect on remote", permission_mode: "ask" },
    });
  });

  it("Probe 7 [P1-4A]: cached cross-node switch allows typing while node loads and only locks submit button", async () => {
    let resolveRemoteSettings!: (v: unknown) => void;
    let rSettingsCalls = 0;

    const { calls, replies } = await mountApp(
      [
        { thread_id: "r", origin_node_id: "remote" },
        { thread_id: "l", origin_node_id: "local" },
      ],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => [
          mkEvent(thread_id, 1, "turn-1", "turn_completed", { final_text: `History ${thread_id}` }),
        ],
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote") {
            rSettingsCalls += 1;
            if (rSettingsCalls === 1) return remoteSettings;
            return new Promise(resolve => { resolveRemoteSettings = resolve; });
          }
          return localSettings;
        },
      },
    );

    await click("Codex · r");
    await click("Codex · l");
    await click("Codex · r");

    // Cached history renders immediately AND textarea MUST remain enabled for typing!
    expect(screen.getByText("History r")).toBeTruthy();
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);

    typeIn("消息", "Typing while remote node loads");
    expect(textarea.value).toBe("Typing while remote node loads");

    // Submit button MUST be disabled and submitting blocked until remote node resolves
    const sendBtn = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(true);
    replies["thread.prompt"] = "turn-r-typed";
    await act(async () => {
      fireEvent.submit(textarea.closest("form")!);
    });
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(0);

    // Once remote node resolves, submit unlocks and sends cleanly!
    await act(async () => {
      resolveRemoteSettings(remoteSettings);
    });
    expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
    await click("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "r", text: "Typing while remote node loads", permission_mode: "ask" },
    });
  });

  it("Probe 8 [P1-4B]: 100-event first replay page blocks stale-running enqueue until trailing turn_completed notification arrives", async () => {
    let t1SubCount = 0;
    const page1Deltas: ThreadEvent[] = [];
    for (let seq = 2; seq <= 101; seq += 1) {
      page1Deltas.push(mkEvent("t1", seq, "turn-old", "assistant_delta", { text: "x" }));
    }

    const { calls, replies, push } = await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }],
      {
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

    await click("Codex · t1");
    await click("Codex · t2");

    // Return to cached t1: initial subscribe returns 100 assistant_delta events (seq 2..101),
    // while seq 102 turn_completed has NOT yet arrived via event.thread_event!
    await click("Running turn");

    // Textarea must allow typing, while submitting "fresh" MUST NOT mis-enqueue!
    const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(false);
    typeIn("消息", "fresh");
    await act(async () => {
      fireEvent.submit(textarea.closest("form")!);
    });
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(calls.filter(c => c.method === "thread.prompt")).toHaveLength(0);
    expect(textarea.value).toBe("fresh");

    // Now trailing notification delivers seq 102 turn_completed
    push("event.thread_event", {
      event: mkEvent("t1", 102, "turn-old", "turn_completed", { final_text: "Old done" }),
    });

    replies["thread.prompt"] = "turn-fresh";
    await click("发送");
    expect(calls.filter(c => c.method === "thread.queue_enqueue")).toHaveLength(0);
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t1", text: "fresh", permission_mode: "ask" },
    });
  });

  it("Probe 9 [P1-5]: delayed 2000ms and post-timeout user_message retracts unedited auto-restored draft without touching user edits", async () => {
    vi.useFakeTimers();
    const hugeText = "Z".repeat(131_072);

    const { replies, push, socket } = await mountApp([{ thread_id: "t1" }], {
      "thread.subscribe": [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "Ready" })],
    });

    await click("Codex · t1");

    // Case 9a: 2,000ms delayed user_message after turn_started leaves 1 bubble and empty draft
    replies["thread.prompt"] = () => new Promise(() => {});
    typeIn("消息", hugeText);
    await click("发送");

    await act(async () => { socket.onclose!(); });
    replies["thread.subscribe"] = [
      mkEvent("t1", 2, "turn-huge-1", "turn_started", { started_at_ms: 1_700_000_000_020 }),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });

    // Advance 2,000ms (past old 1,500ms quiet timer), then push user_message
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    push("event.thread_event", {
      event: mkEvent("t1", 3, "turn-huge-1", "user_message", { text: hugeText }),
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });

    expect(timelineUserBubbles(hugeText)).toHaveLength(1);
    expect(document.querySelectorAll(".timeline-stream [data-optimistic-id]")).toHaveLength(0);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

    // Complete turn-huge-1 before testing post-timeout auto-retract
    push("event.thread_event", {
      event: mkEvent("t1", 4, "turn-huge-1", "turn_completed", { final_text: "Done 1" }),
    });

    // Case 9b: Even after a very long timeout auto-restores the draft, an unedited restored draft is auto-retracted when delayed user_message finally arrives
    const hugeText2 = "W".repeat(131_072);
    replies["thread.prompt"] = () => new Promise(() => {});
    typeIn("消息", hugeText2);
    await click("发送");

    await act(async () => { socket.onclose!(); });
    replies["thread.subscribe"] = [
      mkEvent("t1", 5, "turn-huge-2", "turn_started", { started_at_ms: 1_700_000_000_050 }),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });

    // Advance 10,000ms to force timeout auto-restore into draft
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(hugeText2);

    // Delayed authoritative user_message finally arrives -> unedited auto-restored draft MUST be retracted!
    push("event.thread_event", {
      event: mkEvent("t1", 6, "turn-huge-2", "user_message", { text: hugeText2 }),
    });
    expect(timelineUserBubbles(hugeText2)).toHaveLength(1);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

    // Complete turn-huge-2 and verify user-edited restored draft is NEVER overwritten
    push("event.thread_event", {
      event: mkEvent("t1", 7, "turn-huge-2", "turn_completed", { final_text: "Done 2" }),
    });

    const hugeText3 = "V".repeat(131_072);
    replies["thread.prompt"] = () => new Promise(() => {});
    typeIn("消息", hugeText3);
    await click("发送");

    await act(async () => { socket.onclose!(); });
    replies["thread.subscribe"] = [
      mkEvent("t1", 8, "turn-huge-3", "turn_started", { started_at_ms: 1_700_000_000_080 }),
    ];
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(hugeText3);

    // User manually edits the restored draft before delayed user_message arrives
    typeIn("消息", hugeText3 + " edited");
    push("event.thread_event", {
      event: mkEvent("t1", 9, "turn-huge-3", "user_message", { text: hugeText3 }),
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe(hugeText3 + " edited");
  });
});

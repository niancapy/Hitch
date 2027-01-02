import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NodeAgentSlotConfig, NodeSettingsSnapshot, ThreadEvent } from "@hitch/protocol";
import { App } from "../src/App";
import { openNewChatDraft, openThreadInWorkspace } from "./testHelpers";
import { appendThreadEventsBatch } from "../src/threadEventBatch";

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
  if (label === "消息" && !screen.queryByLabelText("消息")) {
    openNewChatDraft();
  }
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function timelineUserBubbles(text?: string) {
  const nodes = Array.from(document.querySelectorAll(".timeline-stream p.message.user"));
  return text === undefined ? nodes : nodes.filter(node => node.textContent === text);
}

it("Wave1A-1a: shows 0ms optimistic user bubble on blank & existing threads, reconciles without duplication, rolls back on RPC error, and isolates across threads", async () => {
  let resolveCreate!: (v: unknown) => void;
  let resolvePrompt1!: (v: unknown) => void;
  let rejectPrompt2!: (v: unknown) => void;
  let resolvePrompt3!: (v: unknown) => void;

  const { replies, push } = await mountApp(
    [{ thread_id: "t1" }, { thread_id: "t2" }],
    {
      "thread.subscribe": ({ thread_id }: { thread_id: string }) =>
        thread_id === "t1" || thread_id === "t2"
          ? [
              {
                thread_id,
                turn_id: "turn-0",
                item_id: null,
                seq: 1,
                event_kind: "turn_completed",
                payload: { final_text: "Ready " + thread_id },
                created_at_ms: 10,
              },
            ]
          : [],
    },
  );

  // 1. Blank page new-thread transition: optimistic bubble appears immediately before thread.create resolves
  replies["thread.create"] = () => new Promise(resolve => { resolveCreate = resolve; });
  replies["thread.prompt"] = () => new Promise(resolve => { resolvePrompt1 = resolve; });
  typeIn("消息", "First zero-ms bubble");
  await click("发送");

  expect(timelineUserBubbles("First zero-ms bubble")).toHaveLength(1);

  await act(async () => {
    resolveCreate({
      thread_id: "t-new",
      adapter: { slot: "codex" },
      origin_node_id: "local",
      workspace_path: "/example",
    });
  });
  expect(timelineUserBubbles("First zero-ms bubble")).toHaveLength(1);

  await act(async () => {
    resolvePrompt1("turn-new-1");
  });
  expect(timelineUserBubbles("First zero-ms bubble")).toHaveLength(1);

  // Server pushes matching user_message -> reconciles cleanly, NEVER duplicated
  push("event.thread_event", {
    event: {
      thread_id: "t-new",
      turn_id: "turn-new-1",
      item_id: null,
      seq: 1,
      event_kind: "user_message",
      payload: { text: "First zero-ms bubble" },
      created_at_ms: 100,
    },
  });
  expect(timelineUserBubbles("First zero-ms bubble")).toHaveLength(1);
  expect(document.querySelectorAll(".timeline-stream [data-optimistic-id]")).toHaveLength(0);

  // 2. Existing thread RPC failure: optimistic bubble appears immediately, then retracts on error with lossless draft rollback
  await click("Codex · t1");
  replies["thread.prompt"] = () => new Promise(resolve => { rejectPrompt2 = resolve; });
  typeIn("消息", "Will fail prompt");
  await click("发送");
  expect(timelineUserBubbles("Will fail prompt")).toHaveLength(1);
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");

  await act(async () => {
    rejectPrompt2(new Error("RPC rejected"));
  });
  expect(timelineUserBubbles("Will fail prompt")).toHaveLength(0);
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Will fail prompt");
  expect(screen.getByRole("alert").textContent).toContain("RPC rejected");

  // 3. Thread & tab-close isolation: optimistic bubble in t1 never leaks into t2
  replies["thread.prompt"] = () => new Promise(resolve => { resolvePrompt3 = resolve; });
  typeIn("消息", "Only in t1");
  await click("发送");
  expect(timelineUserBubbles("Only in t1")).toHaveLength(1);

  await click("Codex · t2");
  expect(timelineUserBubbles("Only in t1")).toHaveLength(0);

  // Closing t1 tab while t2 is open never leaks t1 optimistic bubble into t2
  await click("Codex · t1");
  expect(timelineUserBubbles("Only in t1")).toHaveLength(1);
  await click("关闭 Codex · t1");
  expect(timelineUserBubbles("Only in t1")).toHaveLength(0);

  await click("Codex · t1");
  expect(timelineUserBubbles("Only in t1")).toHaveLength(1);

  await act(async () => {
    resolvePrompt3("turn-t1-2");
  });
  push("event.thread_event", {
    event: {
      thread_id: "t1",
      turn_id: "turn-t1-2",
      item_id: null,
      seq: 2,
      event_kind: "user_message",
      payload: { text: "Only in t1" },
      created_at_ms: 200,
    },
  });
  expect(timelineUserBubbles("Only in t1")).toHaveLength(1);
  expect(document.querySelectorAll(".timeline-stream [data-optimistic-id]")).toHaveLength(0);
});

it("Wave1A-1b: keeps optimistic bubble across disconnect and reconciles after reconnect replay (both committed and lost)", async () => {
  vi.useFakeTimers();
  const { replies, socket } = await mountApp([{ thread_id: "t1" }], {
    "thread.subscribe": [
      {
        thread_id: "t1",
        turn_id: "turn-0",
        item_id: null,
        seq: 1,
        event_kind: "turn_completed",
        payload: { final_text: "Ready" },
        created_at_ms: 10,
      },
    ],
  });

  await click("Codex · t1");

  // Case A: Prompt sent -> WebSocket disconnects before RPC reply -> server actually received it
  replies["thread.prompt"] = () => new Promise(() => {});
  typeIn("消息", "Committed before drop");
  await click("发送");
  expect(timelineUserBubbles("Committed before drop")).toHaveLength(1);

  await act(async () => {
    socket.onclose!();
  });
  // Bubble stays visible while disconnected (result unknown, do NOT prematurely delete)
  expect(timelineUserBubbles("Committed before drop")).toHaveLength(1);

  replies["thread.subscribe"] = [
    {
      thread_id: "t1",
      turn_id: "turn-1",
      item_id: null,
      seq: 2,
      event_kind: "user_message",
      payload: { text: "Committed before drop" },
      created_at_ms: 20,
    },
    {
      thread_id: "t1",
      turn_id: "turn-1",
      item_id: null,
      seq: 3,
      event_kind: "turn_completed",
      payload: { final_text: "Server got it" },
      created_at_ms: 30,
    },
  ];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
    socket.onopen!();
  });

  expect(timelineUserBubbles("Committed before drop")).toHaveLength(1);
  expect(document.querySelectorAll(".timeline-stream [data-optimistic-id]")).toHaveLength(0);
  expect(screen.getByText("Server got it")).toBeTruthy();

  // Case B: Prompt sent -> WebSocket disconnects -> server NEVER received it -> reconnect clears orphan & returns draft
  replies["thread.prompt"] = () => new Promise(() => {});
  typeIn("消息", "Lost on drop");
  await click("发送");
  expect(timelineUserBubbles("Lost on drop")).toHaveLength(1);

  await act(async () => {
    socket.onclose!();
  });
  expect(timelineUserBubbles("Lost on drop")).toHaveLength(1);

  replies["thread.subscribe"] = [];
  await act(async () => {
    await vi.advanceTimersByTimeAsync(500);
    socket.onopen!();
  });

  expect(timelineUserBubbles("Lost on drop")).toHaveLength(0);
  expect(document.querySelectorAll(".timeline-stream [data-optimistic-id]")).toHaveLength(0);
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("Lost on drop");
});

it("Wave1A-2: renders cached threads immediately (stale-while-revalidate) and runs cross-node subscribe + loadNode in parallel with stale-write guard", async () => {
  let resolveSlowSubT1!: (v: unknown) => void;
  let resolveRemoteSub!: (v: unknown) => void;
  let resolveRemoteSettings!: (v: unknown) => void;
  let t1SubCount = 0;

  const { calls, replies } = await mountApp(
    [
      { thread_id: "t1", origin_node_id: "local" },
      { thread_id: "t2", origin_node_id: "local" },
      { thread_id: "t-remote", origin_node_id: "remote" },
    ],
    {
      "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
        if (thread_id === "t1") {
          t1SubCount += 1;
          if (t1SubCount === 1) {
            return [
              {
                thread_id: "t1",
                turn_id: "turn-1",
                item_id: null,
                seq: 1,
                event_kind: "turn_completed",
                payload: { final_text: "Cached history in t1" },
                created_at_ms: 10,
              },
            ];
          }
          return new Promise(resolve => { resolveSlowSubT1 = resolve; });
        }
        if (thread_id === "t-remote") {
          return new Promise(resolve => { resolveRemoteSub = resolve; });
        }
        return [
          {
            thread_id: "t2",
            turn_id: "turn-2",
            item_id: null,
            seq: 1,
            event_kind: "turn_completed",
            payload: { final_text: "History in t2" },
            created_at_ms: 10,
          },
        ];
      },
    },
  );

  // Warm cache for t1 then switch to t2
  await click("Codex · t1");
  expect(screen.getByText("Cached history in t1")).toBeTruthy();
  await click("Codex · t2");
  expect(screen.getByText("History in t2")).toBeTruthy();

  // Switching back to cached t1 MUST render cached history immediately BEFORE slow subscribe resolves, and not block Composer
  await click("Codex · t1");
  expect(screen.getByText("Cached history in t1")).toBeTruthy();
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).disabled).toBe(false);

  await act(async () => {
    resolveSlowSubT1([
      {
        thread_id: "t1",
        turn_id: "turn-1b",
        item_id: null,
        seq: 2,
        event_kind: "assistant_delta",
        payload: { text: "Revalidated delta" },
        created_at_ms: 20,
      },
    ]);
  });
  expect(screen.getByText("Revalidated delta")).toBeTruthy();

  // Cross-node switch to t-remote: subscribe and node.settings_get MUST be initiated in parallel
  replies["node.settings_get"] = ({ target_node_id }: { target_node_id: string }) => {
    if (target_node_id === "remote") {
      return new Promise(resolve => { resolveRemoteSettings = resolve; });
    }
    return localSettings;
  };
  await click("Codex · t-remote");

  expect(
    calls.some(c => c.method === "thread.subscribe" && (c.params as { thread_id: string }).thread_id === "t-remote"),
  ).toBe(true);
  expect(
    calls.some(c => c.method === "node.settings_get" && (c.params as { target_node_id: string }).target_node_id === "remote"),
  ).toBe(true);

  // Navigate back to t2 before remote responses settle -> late remote responses MUST NOT overwrite active thread or node
  await click("Codex · t2");
  expect(screen.getByText("History in t2")).toBeTruthy();

  await act(async () => {
    resolveRemoteSub([
      {
        thread_id: "t-remote",
        turn_id: "turn-r",
        item_id: null,
        seq: 1,
        event_kind: "turn_completed",
        payload: { final_text: "Remote answer" },
        created_at_ms: 30,
      },
    ]);
    resolveRemoteSettings(remoteSettings);
  });

  expect(screen.getByText("History in t2")).toBeTruthy();
  expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("local");

  // Cached cross-node thread renders immediately, guards composer until target node is verified, then unlocks
  let resolveRemoteSettings2!: (v: unknown) => void;
  replies["thread.subscribe"] = ({ thread_id }: { thread_id: string }) =>
    thread_id === "t-remote" ? [] : [];
  replies["node.settings_get"] = ({ target_node_id }: { target_node_id: string }) =>
    target_node_id === "remote"
      ? new Promise(resolve => { resolveRemoteSettings2 = resolve; })
      : localSettings;

  await click("Codex · t-remote");
  expect(screen.getByText("Remote answer")).toBeTruthy();
  // Guard active while snapshot is still "local" for a "remote" thread:
  // user can still type in textarea, while submit button stays disabled until remote node resolves.
  const remoteTextarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
  expect(remoteTextarea.disabled).toBe(false);
  typeIn("消息", "Draft during cross-node load");
  expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(true);

  await act(async () => {
    resolveRemoteSettings2(remoteSettings);
  });
  expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("remote");
  expect((screen.getByLabelText("消息") as HTMLTextAreaElement).disabled).toBe(false);
  expect((screen.getByRole("button", { name: "发送" }) as HTMLButtonElement).disabled).toBe(false);
});

it("Wave1A-3a: flushes first streaming delta immediately (0ms), batches subsequent deltas per frame (<=32ms), and synchronously flushes on boundary events", async () => {
  vi.useFakeTimers();
  let rafCallback: FrameRequestCallback | null = null;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafCallback = cb;
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    rafCallback = null;
  });

  const { push } = await mountApp([{ thread_id: "t1" }], {
    "thread.subscribe": [
      {
        thread_id: "t1",
        turn_id: "turn-1",
        item_id: null,
        seq: 1,
        event_kind: "user_message",
        payload: { text: "Stream test" },
        created_at_ms: 10,
      },
    ],
  });

  await click("Codex · t1");

  // 1. First assistant_delta renders immediately at 0ms without advancing rAF or timers
  push("event.thread_event", {
    event: {
      thread_id: "t1",
      turn_id: "turn-1",
      item_id: null,
      seq: 2,
      event_kind: "assistant_delta",
      payload: { text: "A" },
      created_at_ms: 11,
    },
  });
  expect(screen.getByText("A")).toBeTruthy();

  // 2. Subsequent deltas are buffered and NOT rendered until next frame (or <=32ms fallback)
  push("event.thread_event", {
    event: {
      thread_id: "t1",
      turn_id: "turn-1",
      item_id: null,
      seq: 3,
      event_kind: "assistant_delta",
      payload: { text: "B" },
      created_at_ms: 12,
    },
  });
  push("event.thread_event", {
    event: {
      thread_id: "t1",
      turn_id: "turn-1",
      item_id: null,
      seq: 4,
      event_kind: "assistant_delta",
      payload: { text: "C" },
      created_at_ms: 13,
    },
  });
  expect(screen.queryByText("ABC")).toBeNull();
  expect(screen.getByText("A")).toBeTruthy();

  // Flush on next animation frame
  await act(async () => {
    if (rafCallback) rafCallback(16);
    else vi.advanceTimersByTime(32);
  });
  expect(screen.getByText("ABC")).toBeTruthy();

  // 3. Buffered deltas MUST flush synchronously in exact seq order when a boundary event arrives (tool_call / turn_completed)
  push("event.thread_event", {
    event: {
      thread_id: "t1",
      turn_id: "turn-1",
      item_id: null,
      seq: 5,
      event_kind: "assistant_delta",
      payload: { text: "D" },
      created_at_ms: 14,
    },
  });
  expect(screen.queryByText("ABCD")).toBeNull();

  push("event.thread_event", {
    event: {
      thread_id: "t1",
      turn_id: "turn-1",
      item_id: null,
      seq: 6,
      event_kind: "turn_completed",
      payload: {},
      created_at_ms: 15,
    },
  });
  // Without advancing timers/rAF, buffered "D" is flushed immediately ahead of turn_completed
  expect(screen.getByText("ABCD")).toBeTruthy();

  // 4. First thought_delta flushes at 0ms, subsequent thought_delta batches, and background tab flushes within 32ms
  const hiddenSpy = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  try {
    push("event.thread_event", {
      event: {
        thread_id: "t1",
        turn_id: "turn-2",
        item_id: null,
        seq: 7,
        event_kind: "thought_delta",
        payload: { text: "T1" },
        created_at_ms: 16,
      },
    });
    expect(screen.getByText("T1")).toBeTruthy();

    push("event.thread_event", {
      event: {
        thread_id: "t1",
        turn_id: "turn-2",
        item_id: null,
        seq: 8,
        event_kind: "thought_delta",
        payload: { text: "+T2" },
        created_at_ms: 17,
      },
    });
    expect(screen.queryByText("T1+T2")).toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(32);
    });
    expect(screen.getByText("T1+T2")).toBeTruthy();
  } finally {
    hiddenSpy.mockRestore();
  }
});

it("Wave1A-3b: decouples global busy so slow workbench lists never block initial chat composer input or sending", async () => {
  const never = () => new Promise(() => {});
  const { calls, replies } = await mountApp([{ thread_id: "t1" }], {
    "project.list": never,
    "mount.list": never,
    "board.issue_list": never,
    "group.list": [],
    "bot.list": never,
    "takeover.list": never,
    "turn.continuation_list": never,
  });

  // Core chat path (/health + node + hosts + threads) is ready -> composer MUST be usable immediately!
  openNewChatDraft();
  const textarea = screen.getByLabelText("消息") as HTMLTextAreaElement;
  expect(textarea.disabled).toBe(false);

  replies["thread.create"] = {
    thread_id: "t-fast",
    adapter: { slot: "codex" },
    origin_node_id: "local",
    workspace_path: "/example",
  };
  replies["thread.prompt"] = "turn-fast";
  typeIn("消息", "Send while slow lists load");
  await click("发送");

  expect(calls).toContainEqual({
    method: "thread.prompt",
    params: { thread_id: "t-fast", text: "Send while slow lists load" },
  });
});

it("Wave1A-3c: appendThreadEventsBatch appends batches in one pass and preserves exact seq dedup and rollback projection", () => {
  const mk = (seq: number, event_kind: ThreadEvent["event_kind"], payload: ThreadEvent["payload"]): ThreadEvent => ({
    thread_id: "t1",
    turn_id: "turn-1",
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 100 + seq,
  });

  const base = [mk(1, "user_message", { text: "hi" }), mk(2, "assistant_delta", { text: "A" })];
  const same = appendThreadEventsBatch(base, []);
  expect(same).toBe(base);

  const appended = appendThreadEventsBatch(base, [
    mk(3, "assistant_delta", { text: "B" }),
    mk(4, "assistant_delta", { text: "C" }),
  ]);
  expect(appended.map(e => e.seq)).toEqual([1, 2, 3, 4]);

  // Duplicate seq is ignored and out-of-order seq is sorted
  const deduped = appendThreadEventsBatch(appended, [
    mk(3, "assistant_delta", { text: "DUP" }),
    mk(6, "assistant_delta", { text: "E" }),
    mk(5, "assistant_delta", { text: "D" }),
  ]);
  expect(deduped.map(e => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(deduped[2]!.payload).toEqual({ text: "B" });

  // Rollback projects visible events accurately
  const rolled = appendThreadEventsBatch(deduped, [
    mk(7, "rolled_back", { kind: "rolled_back", seq_before_turn: 1 }),
  ]);
  expect(rolled.map(e => e.seq)).toEqual([1, 7]);
});

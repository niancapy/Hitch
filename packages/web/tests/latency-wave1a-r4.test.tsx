import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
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

describe("Wave 1A round-4 final 2-point closures (stale reconnect watermark + cold queue_list error)", () => {
  it("R4-1 [P0-A]: disconnect invalidates stale authoritativeLastSeq so failed remote cold-switch never unlocks t1 early or swallows draft", async () => {
    vi.useFakeTimers();
    let reconnectPhase = 0;
    let resolveT1ReconnectSub: ((v: unknown) => void) | null = null;
    let resolveRemoteSettingsFail: ((v: unknown) => void) | null = null;
    let resolveT2Sub: ((v: unknown) => void) | null = null;

    const { calls, replies, push, socket } = await mountApp(
      [
        { thread_id: "t1", origin_node_id: "local", last_seq: 1, status: "idle" },
        { thread_id: "t2", origin_node_id: "remote", last_seq: 1, status: "idle" },
      ],
      {
        "thread.list": () => [
          {
            thread_id: "t1",
            adapter: { slot: "codex" },
            origin_node_id: "local",
            workspace_path: "/example",
            last_seq: reconnectPhase === 0 ? 1 : 4,
            status: "idle",
          },
          {
            thread_id: "t2",
            adapter: { slot: "codex" },
            origin_node_id: "remote",
            workspace_path: "/example",
            last_seq: 1,
            status: "idle",
          },
        ],
        "thread.subscribe": ({ thread_id, after_seq }: { thread_id: string; after_seq: number }) => {
          if (thread_id === "t1") {
            if (reconnectPhase === 0) {
              return [mkEvent("t1", 1, "turn-0", "turn_completed", { final_text: "T1 initial" })];
            }
            if (reconnectPhase === 1) {
              return new Promise(resolve => { resolveT1ReconnectSub = resolve; });
            }
            const rest = [
              mkEvent("t1", 2, "turn-other", "turn_started", { started_at_ms: 1_700_000_000_020 }),
              mkEvent("t1", 3, "turn-other", "user_message", { text: "again" }),
              mkEvent("t1", 4, "turn-other", "turn_completed", { final_text: "Other finished" }),
            ];
            return rest.filter(e => e.seq > after_seq);
          }
          return new Promise(resolve => { resolveT2Sub = resolve; });
        },
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote") {
            return new Promise(resolve => { resolveRemoteSettingsFail = resolve; });
          }
          return localSettings;
        },
      },
    );

    // 1. Open t1 cleanly at seq 1 (authoritativeLastSeq = 1)
    await click("Codex · t1");
    expect(screen.getByText("T1 initial")).toBeTruthy();

    // 2. Disconnect, then reconnect with new thread.list reporting t1 last_seq=4 while t1 subscribe hangs
    await act(async () => { socket.onclose!(); });
    reconnectPhase = 1;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    // 3. Cold-open remote t2: t2 replay arrives first (updating gateway.events), then remote node load fails
    await click("Codex · t2");
    await act(async () => {
      resolveT2Sub!([mkEvent("t2", 1, "turn-t2", "turn_completed", { final_text: "T2 remote" })]);
    });
    await act(async () => {
      resolveRemoteSettingsFail!(new Error("remote node unreachable"));
    });

    // Also push an unrelated thread event to verify arbitrary event pushes cannot unlock t1 prematurely
    push("event.thread_event", {
      event: mkEvent("t2", 2, "turn-t2-b", "turn_completed", { final_text: "T2 extra" }),
    });

    // 4. t1 MUST still be blocked from submitting while its reconnect replay has not caught up!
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

    // 5. Release t1's reconnect replay (seq 2..4 with other client's "again") -> now t1 legitimately unlocks
    await act(async () => {
      resolveT1ReconnectSub!([
        mkEvent("t1", 2, "turn-other", "turn_started", { started_at_ms: 1_700_000_000_020 }),
        mkEvent("t1", 3, "turn-other", "user_message", { text: "again" }),
        mkEvent("t1", 4, "turn-other", "turn_completed", { final_text: "Other finished" }),
      ]);
    });

    const sendBtn = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    // 6. Send "  again  " against clean watermark=4, disconnect before response, reconnect -> draft MUST survive!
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

  it("R4-2 [P0-B]: disconnect invalidates stale authoritativeLastSeq on cached running thread so reconnect never mis-enqueues before idle replay finishes", async () => {
    vi.useFakeTimers();
    let reconnected = false;
    let resolveT1ReconnectSub: ((v: unknown) => void) | null = null;
    let resolveRemoteSettingsFail: ((v: unknown) => void) | null = null;
    let resolveT2Sub: ((v: unknown) => void) | null = null;

    const { calls, replies, push, socket } = await mountApp(
      [
        { thread_id: "t1", origin_node_id: "local", last_seq: 1, status: "running" },
        { thread_id: "t2", origin_node_id: "remote", last_seq: 1, status: "idle" },
      ],
      {
        "thread.list": () => [
          {
            thread_id: "t1",
            adapter: { slot: "codex" },
            origin_node_id: "local",
            workspace_path: "/example",
            last_seq: reconnected ? 2 : 1,
            status: reconnected ? "idle" : "running",
          },
          {
            thread_id: "t2",
            adapter: { slot: "codex" },
            origin_node_id: "remote",
            workspace_path: "/example",
            last_seq: 1,
            status: "idle",
          },
        ],
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            if (!reconnected) {
              return [mkEvent("t1", 1, "turn-old", "user_message", { text: "Still running before drop" })];
            }
            return new Promise(resolve => { resolveT1ReconnectSub = resolve; });
          }
          return new Promise(resolve => { resolveT2Sub = resolve; });
        },
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) => {
          if (target_node_id === "remote") {
            return new Promise(resolve => { resolveRemoteSettingsFail = resolve; });
          }
          return localSettings;
        },
        "thread.queue_enqueue": () => ({
          item: {
            queue_id: "q-bad",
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

    // 1. Open running t1 at seq 1 (authoritativeLastSeq = 1)
    await click("Codex · t1");

    // 2. Disconnect, then reconnect with thread.list showing idle (last_seq=2) while t1 subscribe hangs
    await act(async () => { socket.onclose!(); });
    reconnected = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });

    // 3. Failed cold-open of remote t2 + unrelated thread event must NOT unlock stale running t1
    await click("Codex · t2");
    await act(async () => {
      resolveT2Sub!([mkEvent("t2", 1, "turn-t2", "turn_completed", { final_text: "T2 remote" })]);
    });
    await act(async () => {
      resolveRemoteSettingsFail!(new Error("remote node unreachable"));
    });
    push("event.thread_event", {
      event: mkEvent("t2", 2, "turn-t2-b", "turn_completed", { final_text: "T2 extra" }),
    });

    // 4. Attempting to submit MUST be blocked and MUST emit 0 thread.queue_enqueue calls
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

    // 5. Once t1 reconnect subscribe delivers seq 2 turn_completed, t1 unlocks as idle and sends thread.prompt
    await act(async () => {
      resolveT1ReconnectSub!([
        mkEvent("t1", 2, "turn-old", "turn_completed", { final_text: "Finished while offline" }),
      ]);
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

  it("R4-3 [P1]: cold-opening t2 preserves queue_list error that fails before subscribe activates, while discarding cancelled cold-switch errors", async () => {
    let resolveT2Sub!: (v: unknown) => void;
    let resolveT2Queue!: (v: unknown) => void;
    let resolveT3Sub!: (v: unknown) => void;
    let resolveT3Queue!: (v: unknown) => void;

    await mountApp(
      [{ thread_id: "t1" }, { thread_id: "t2" }, { thread_id: "t3" }],
      {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t1") {
            return [mkEvent("t1", 1, "turn-1", "turn_completed", { final_text: "T1 body" })];
          }
          if (thread_id === "t2") {
            return new Promise(resolve => { resolveT2Sub = resolve; });
          }
          return new Promise(resolve => { resolveT3Sub = resolve; });
        },
        "thread.queue_list": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t2") {
            return new Promise(resolve => { resolveT2Queue = resolve; });
          }
          if (thread_id === "t3") {
            return new Promise(resolve => { resolveT3Queue = resolve; });
          }
          return { thread_id, items: [] };
        },
      },
    );

    // 1. Open t1 cleanly
    await click("Codex · t1");
    expect(screen.getByText("T1 body")).toBeTruthy();

    // 2. Cold-open t2: queue_list(t2) fails BEFORE subscribe(t2) resolves
    await click("Codex · t2");
    await act(async () => {
      resolveT2Queue(new Error("t2 queue unavailable"));
    });

    // While still on t1 awaiting t2 activation, t1 must NOT show t2's alert yet
    expect(screen.getByText("T1 body")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    // Now subscribe(t2) resolves and activates t2 -> deferred queue_list error MUST surface immediately!
    await act(async () => {
      resolveT2Sub([mkEvent("t2", 1, "turn-2", "turn_completed", { final_text: "T2 body" })]);
    });
    expect(screen.getByText("T2 body")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("t2 queue unavailable");

    // 3. Switch back to t1 (clears alert), then cold-open t3 whose queue_list fails BEFORE user cancels back to t1
    await click("Codex · t1");
    expect(screen.getByText("T1 body")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();

    await click("Codex · t3");
    await act(async () => {
      resolveT3Queue(new Error("t3 queue cancelled"));
    });
    // Cancel t3 by clicking t1 before t3 activates, then settle t3's stale subscribe
    await click("Codex · t1");
    await act(async () => {
      resolveT3Sub([mkEvent("t3", 1, "turn-3", "turn_completed", { final_text: "T3 body" })]);
    });

    // Cancelled t3's stashed queue_list error MUST be discarded and NEVER pollute t1!
    expect(screen.getByText("T1 body")).toBeTruthy();
    expect(screen.queryByText("T3 body")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

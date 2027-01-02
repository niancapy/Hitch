import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  PermissionMode,
  PermissionRequest,
  ThreadEvent,
  ThreadSummary,
} from "@hitch/protocol";
import { App } from "../src/App";
import { openNewChatDraft, openThreadInWorkspace } from "./testHelpers";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const baseSlot: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  default_model: "gpt-5.4",
  default_effort: null,
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

function makeSettings(overrides: Partial<NodeSettingsSnapshot> = {}): NodeSettingsSnapshot {
  return {
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "DevHost",
    os_arch: "darwin-aarch64",
    daemon_version: "2.0.0",
    config_revision: 1,
    worktree_root: "/tmp/worktrees",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 0,
    daily_api_cap_usd: 20,
    builtin_pi_providers: [],
    agent_configs: [baseSlot],
    agent_probes: [],
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadSummary> & { thread_id: string }): ThreadSummary {
  return {
    origin_node_id: "local",
    trace_id: "trace-1",
    thread_kind: "direct",
    project_id: null,
    issue_id: null,
    bot_id: null,
    adapter: { slot: "codex" },
    workspace_path: "/tmp/repo",
    last_seq: 0,
    status: "idle",
    created_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

function makeEvent(
  thread_id: string,
  seq: number,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
  turn_id = "turn-1",
): ThreadEvent {
  return {
    thread_id,
    turn_id,
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 100,
  };
}

async function mountApp(options: {
  settings?: NodeSettingsSnapshot;
  threads?: ThreadSummary[];
  replies?: Record<string, unknown>;
} = {}) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ node_id: "local", display_name: "DevHost" }),
    }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
  );

  const nodeSettings = options.settings ?? makeSettings();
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
    "orchestrator.tasks_list": ({ parent_thread_id }: { parent_thread_id: string }) => ({ parent_thread_id, hold: false, tasks: [], runs: [] }),
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-28",
        today_spent_usd: 0,
        daily_cap_usd: 20,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": { local_node_id: "local", local_display_name: "DevHost", servers: [], ssh_targets: [] },
    "node.settings_get": nodeSettings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "node.agents_probe": [],
    "agent.capabilities_refresh": { entries: [], degraded_slots: [] } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "inbox.list": [],
    "inbox.list_proposals": [],
    "inbox.resolve_permission": null,
    "thread.cancel": null,
    "thread.unsubscribe": { unsubscribed: true },
    ...(options.replies ?? {}),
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
      const respond = (value: unknown) => {
        const body = value instanceof Error ? { error: { code: 409, message: value.message } } : { result: value };
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
      };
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

  openNewChatDraft();
  await act(async () => {
    await Promise.resolve();
  });
  return { calls, replies, push, socket };
}

async function clickButton(name: string | RegExp) {
  if (name === "新建对话") {
    openNewChatDraft(true);
    await act(async () => {});
    return;
  }
  if (typeof name === "string" && name.startsWith("Codex · ")) {
    openThreadInWorkspace(name);
    await act(async () => {});
    return;
  }
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

describe("Auto-approve UI/UX & permission state sync (web e2e)", () => {
  it("inherits blank-draft permission_mode: auto when creating Chat thread via WorkerLauncher and clears draft version on success", async () => {
    let createdCount = 0;
    const { calls } = await mountApp({
      replies: {
        "thread.create": ({ permission_mode }: { permission_mode?: PermissionMode }) => {
          createdCount += 1;
          return makeThread({
            thread_id: `t-launch-${createdCount}`,
            permission_mode,
          });
        },
        "thread.subscribe": [],
      },
    });

    // Select auto on blank draft Composer
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    expect(screen.getByRole("button", { name: "权限模式：帮我批准" }).getAttribute("data-permission-mode")).toBe("auto");

    // Launch a Chat Worker via WorkerLauncher -> must inherit permission_mode: "auto"
    await clickButton("新建 Worker");
    await clickButton("启动 Worker");

    expect(calls).toContainEqual({
      method: "thread.create",
      params: expect.objectContaining({
        target_node_id: "local",
        thread_kind: "direct",
        permission_mode: "auto",
      }),
    });

    // Newly created thread retains auto in Composer pill
    const createdPermBtn = screen.getByRole("button", { name: "权限模式：帮我批准" });
    expect(createdPermBtn.getAttribute("data-permission-mode")).toBe("auto");
    expect(createdPermBtn.textContent).toContain("帮我批准");

    // Starting a brand-new blank draft resets cleanly to default "ask" (blank draft was cleared after launch)
    await clickButton("新建对话");
    expect(screen.getByRole("button", { name: "权限模式：请求批准" }).getAttribute("data-permission-mode")).toBe("ask");
  });

  it("keeps permission_mode: auto and full_access when creating thread directly from blank draft send", async () => {
    const { calls } = await mountApp({
      replies: {
        "thread.create": ({ permission_mode }: { permission_mode?: PermissionMode }) =>
          makeThread({ thread_id: `t-direct-${permission_mode}`, permission_mode }),
        "thread.subscribe": [],
        "thread.prompt": "turn-1",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Run tests in workspace" } });
    await clickButton("发送");

    expect(calls).toContainEqual({
      method: "thread.create",
      params: expect.objectContaining({
        permission_mode: "auto",
      }),
    });
    expect(screen.getByRole("button", { name: "权限模式：帮我批准" }).getAttribute("data-permission-mode")).toBe("auto");

    // New blank draft -> select full_access (完全访问) -> thread.create sends full_access
    await clickButton("新建对话");
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));
    expect(screen.getByRole("button", { name: "权限模式：完全访问" }).getAttribute("data-permission-mode")).toBe("full_access");
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "YOLO deploy script" } });
    await clickButton("发送");

    expect(calls).toContainEqual({
      method: "thread.create",
      params: expect.objectContaining({
        permission_mode: "full_access",
      }),
    });
    expect(screen.getByRole("button", { name: "权限模式：完全访问" }).getAttribute("data-permission-mode")).toBe("full_access");
  });

  it("shows next-turn permission hint when switching mode mid-turn, clears when turn completes, and sends new permission_mode on next turn", async () => {
    const tRun = makeThread({ thread_id: "t-mid", permission_mode: "ask", last_seq: 2, status: "running" });

    const { calls, push } = await mountApp({
      threads: [tRun],
      replies: {
        "thread.subscribe": [
          makeEvent("t-mid", 1, "turn_started", { has_checkpoint: true }, "turn-1"),
          makeEvent("t-mid", 2, "user_message", { text: "Working on task" }, "turn-1"),
        ],
        "thread.prompt": "turn-2",
      },
    });

    await clickButton("Codex · t-mid");
    expect(screen.getByRole("button", { name: "权限模式：请求批准" }).getAttribute("data-permission-mode")).toBe("ask");
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to auto while turn-1 is running -> hint shows
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    expect(screen.getByText("权限已切换为「帮我批准」，将在下一轮生效")).toBeTruthy();

    // Revert back to ask -> hint disappears
    fireEvent.click(screen.getByRole("button", { name: "权限模式：帮我批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /请求批准/ }));
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to full_access while running -> hint reappears
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));
    expect(screen.getByText("权限已切换为「完全访问」，将在下一轮生效")).toBeTruthy();

    // Turn 1 finishes -> hint disappears, but Composer retains full_access selection
    push("event.thread_event", {
      event: makeEvent("t-mid", 3, "turn_completed", { final_text: "Done turn 1" }, "turn-1"),
    });
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    expect(screen.getByRole("button", { name: "权限模式：完全访问" }).getAttribute("data-permission-mode")).toBe("full_access");

    // Send next turn -> carries permission_mode: "full_access"
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Second turn with full_access" } });
    await clickButton("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: {
        thread_id: "t-mid",
        text: "Second turn with full_access",
        permission_mode: "full_access",
      },
    });
  });

  it("displays auto-approve safety-boundary note in ThreadApprovalBar only for auto-mode threads and normalizes legacy read_only/undefined to ask", async () => {
    const tAuto = makeThread({ thread_id: "t-auto", permission_mode: "auto", last_seq: 2, status: "running" });
    const tAsk = makeThread({ thread_id: "t-ask", permission_mode: "ask", last_seq: 2, status: "running" });
    const tLegacy = makeThread({ thread_id: "t-legacy", last_seq: 2, status: "idle" });

    const reqAuto: PermissionRequest = {
      request_id: "perm-auto-1",
      node_id: "local",
      thread_id: "t-auto",
      turn_id: "turn-1",
      tool_name: "bash",
      summary: JSON.stringify({ command: "rm -rf /tmp/external-dir" }),
      options: ["allow_once", "reject_once"],
      created_at_ms: 1_700_000_000_000,
    };
    const reqAsk: PermissionRequest = {
      request_id: "perm-ask-1",
      node_id: "local",
      thread_id: "t-ask",
      turn_id: "turn-1",
      tool_name: "write_file",
      summary: JSON.stringify({ file_path: "src/index.ts" }),
      options: ["allow_once", "allow_always", "reject_once"],
      created_at_ms: 1_700_000_000_100,
    };

    const expectedBoundaryNote = "当前为「帮我批准」模式；该操作超出工作区范围或属于需人工确认的敏感/高危操作";

    await mountApp({
      threads: [tAuto, tAsk, tLegacy],
      replies: {
        "inbox.list": [reqAuto, reqAsk],
        "thread.subscribe": ({ thread_id }: { thread_id: string }) =>
          thread_id === "t-legacy"
            ? [
                makeEvent(thread_id, 1, "turn_started", { has_checkpoint: false }),
                makeEvent(thread_id, 2, "turn_completed", { final_text: "Done" }),
              ]
            : [
                makeEvent(thread_id, 1, "turn_started", { has_checkpoint: false }),
                makeEvent(thread_id, 2, "user_message", { text: "Run command" }),
              ],
      },
    });

    // Auto thread -> approval bar explains safety boundary
    await clickButton("Codex · t-auto");
    const autoRegion = screen.getByRole("region", { name: "当前会话待审批" });
    expect(within(autoRegion).getByRole("note").textContent).toBe(expectedBoundaryNote);

    // Ask thread -> approval bar does NOT show auto-mode boundary note
    await clickButton("Codex · t-ask");
    const askRegion = screen.getByRole("region", { name: "当前会话待审批" });
    expect(within(askRegion).queryByRole("note")).toBeNull();
    expect(within(askRegion).queryByText(expectedBoundaryNote)).toBeNull();

    // Legacy thread without permission_mode -> normalizes to ask (请求批准)
    await clickButton("Codex · t-legacy");
    const legacyPermBtn = screen.getByRole("button", { name: "权限模式：请求批准" });
    expect(legacyPermBtn.getAttribute("data-permission-mode")).toBe("ask");
    expect(legacyPermBtn.textContent).toContain("请求批准");
  });

  it("P1-1: tracks active queued turn frozen_config.permission_mode in both directions (ask->auto and auto->ask) for Composer hint and ThreadApprovalBar", async () => {
    const tAsk = makeThread({ thread_id: "t-q-ask", permission_mode: "ask", last_seq: 2, status: "running" });
    const tAuto = makeThread({ thread_id: "t-q-auto", permission_mode: "auto", last_seq: 2, status: "running" });
    const expectedBoundaryNote = "当前为「帮我批准」模式；该操作超出工作区范围或属于需人工确认的敏感/高危操作";

    const reqForQueuedAuto: PermissionRequest = {
      request_id: "perm-q-auto",
      node_id: "local",
      thread_id: "t-q-ask",
      turn_id: "turn-2",
      tool_name: "bash",
      summary: JSON.stringify({ command: "cat /etc/hosts" }),
      options: ["allow_once", "reject_once"],
      created_at_ms: 1_700_000_001_000,
    };
    const reqForQueuedAsk: PermissionRequest = {
      request_id: "perm-q-ask",
      node_id: "local",
      thread_id: "t-q-auto",
      turn_id: "turn-2",
      tool_name: "write_file",
      summary: JSON.stringify({ file_path: "src/app.ts" }),
      options: ["allow_once", "allow_always", "reject_once"],
      created_at_ms: 1_700_000_001_100,
    };

    const { replies, push } = await mountApp({
      threads: [tAsk, tAuto],
      replies: {
        "inbox.list": [],
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t-q-ask") {
            return [
              makeEvent("t-q-ask", 1, "turn_started", { has_checkpoint: true }, "turn-1"),
              makeEvent("t-q-ask", 2, "user_message", { text: "Turn 1 ask" }, "turn-1"),
            ];
          }
          return [
            makeEvent("t-q-auto", 1, "turn_started", { has_checkpoint: true }, "turn-1"),
            makeEvent("t-q-auto", 2, "turn_completed", { final_text: "Turn 1 auto done" }, "turn-1"),
            makeEvent(
              "t-q-auto",
              3,
              "turn_started",
              { has_checkpoint: true, queue_id: "q-ask", frozen_config: { agent_slot: "codex", permission_mode: "ask" } },
              "turn-2",
            ),
            makeEvent("t-q-auto", 4, "user_message", { text: "Queued ask turn" }, "turn-2"),
          ];
        },
        "thread.queue_enqueue": ({
          thread_id,
          text,
          frozen_config,
        }: {
          thread_id: string;
          text: string;
          frozen_config: Record<string, unknown>;
        }) => ({
          item: {
            queue_id: "q-auto",
            thread_id,
            position: 0,
            text,
            frozen_config,
            attachments: [],
            status: "queued",
            created_at_ms: 1_700_000_000_500,
            updated_at_ms: 1_700_000_000_500,
          },
        }),
      },
    });

    // Direction 1: persisted "ask" thread runs turn 1, user switches to "auto" and queues turn 2
    await clickButton("Codex · t-q-ask");
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    expect(screen.getByText("权限已切换为「帮我批准」，将在下一轮生效")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Queued auto run" } });
    await clickButton(/加入队列/);

    // While q-auto is queued and Turn 1 is still running, Composer explicitly warns queued items keep frozen permissions
    expect(
      screen.getByText("权限已切换为「帮我批准」，仅对之后新发送的消息生效；队列中已排队的 1 条消息保留各自冻结权限"),
    ).toBeTruthy();

    // Turn 1 ends, q-auto dequeues, and queued Turn 2 starts with frozen_config.permission_mode = "auto" (DB thread.permission_mode stays "ask")
    replies["inbox.list"] = [reqForQueuedAuto];
    push("event.queue_updated", { thread_id: "t-q-ask", items: [] });
    push("event.thread_event", {
      event: makeEvent("t-q-ask", 3, "turn_completed", { final_text: "Turn 1 done" }, "turn-1"),
    });
    push("event.thread_event", {
      event: makeEvent(
        "t-q-ask",
        4,
        "turn_started",
        { has_checkpoint: true, queue_id: "q-auto", frozen_config: { agent_slot: "codex", permission_mode: "auto" } },
        "turn-2",
      ),
    });
    push("event.thread_event", {
      event: makeEvent("t-q-ask", 5, "permission_requested", { request_id: "perm-q-auto", tool_name: "bash" }, "turn-2"),
    });
    push("event.inbox_item", { kind: "permission", ...reqForQueuedAuto });

    // Turn 2 is ALREADY running in auto -> no stale "将在下一轮生效" hint, and approval bar shows auto boundary note
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    const askThreadApproval = screen.getByRole("region", { name: "当前会话待审批" });
    expect(within(askThreadApproval).getByRole("note").textContent).toBe(expectedBoundaryNote);

    // Switching to "ask" while Turn 2 (frozen auto) is running DOES show next-turn hint
    fireEvent.click(screen.getByRole("button", { name: "权限模式：帮我批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /请求批准/ }));
    expect(screen.getByText("权限已切换为「请求批准」，将在下一轮生效")).toBeTruthy();

    // Direction 2: persisted "auto" thread running queued Turn 2 with frozen_config.permission_mode = "ask"
    replies["inbox.list"] = [reqForQueuedAsk];
    push("event.inbox_item", { kind: "permission", ...reqForQueuedAsk });
    await clickButton("Codex · t-q-auto");

    // Current turn is frozen "ask", while thread persisted/Composer mode is "auto" ->
    // approval bar MUST NOT falsely claim auto-approve boundary, and Composer accurately indicates auto applies next turn
    const autoThreadApproval = screen.getByRole("region", { name: "当前会话待审批" });
    expect(within(autoThreadApproval).queryByRole("note")).toBeNull();
    expect(within(autoThreadApproval).queryByText(expectedBoundaryNote)).toBeNull();
    expect(screen.getByText("权限已切换为「帮我批准」，将在下一轮生效")).toBeTruthy();

    // Switching Composer to "ask" matches running frozen "ask" -> hint clears
    fireEvent.click(screen.getByRole("button", { name: "权限模式：帮我批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /请求批准/ }));
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
  });

  it("P1-2: WorkerLauncher only inherits blank-draft auto permission on blank page, and defaults to ask without clearing blank draft when launched from an existing thread", async () => {
    const existing = makeThread({ thread_id: "t-exist", permission_mode: "ask", last_seq: 2 });
    let createdCount = 0;

    const { calls } = await mountApp({
      threads: [existing],
      replies: {
        "thread.create": ({ permission_mode }: { permission_mode?: PermissionMode }) => {
          createdCount += 1;
          return makeThread({ thread_id: `t-lnch-${createdCount}`, permission_mode });
        },
        "thread.subscribe": ({ thread_id }: { thread_id: string }) =>
          thread_id === "t-exist"
            ? [
                makeEvent("t-exist", 1, "turn_started", { has_checkpoint: false }),
                makeEvent("t-exist", 2, "turn_completed", { final_text: "Ready" }),
              ]
            : [],
      },
    });

    // 1. On blank draft page, select auto without sending
    fireEvent.click(screen.getByRole("button", { name: "权限模式：请求批准" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    expect(screen.getByRole("button", { name: "权限模式：帮我批准" }).getAttribute("data-permission-mode")).toBe("auto");

    // 2. Navigate to existing thread t-exist (shows ask)
    await clickButton("Codex · t-exist");
    expect(screen.getByRole("button", { name: "权限模式：请求批准" }).getAttribute("data-permission-mode")).toBe("ask");

    // 3. Launch new Chat Worker from existing thread -> MUST default to "ask", NOT silently inherit hidden blank-draft "auto"
    await clickButton("新建 Worker");
    await clickButton("启动 Worker");

    const createCallsAfterExisting = calls.filter(c => c.method === "thread.create");
    expect(createCallsAfterExisting).toHaveLength(1);
    expect(createCallsAfterExisting[0]!.params).toEqual(
      expect.objectContaining({
        target_node_id: "local",
        thread_kind: "direct",
        permission_mode: "ask",
      }),
    );
    expect(screen.getByRole("button", { name: "权限模式：请求批准" }).getAttribute("data-permission-mode")).toBe("ask");

    // 4. Return to blank draft tab -> blank draft's auto selection MUST NOT have been cleared by the existing-thread launch
    await clickButton("新对话");
    expect(screen.getByRole("button", { name: "权限模式：帮我批准" }).getAttribute("data-permission-mode")).toBe("auto");

    // 5. Launch from blank draft page -> inherits auto and clears blank draft afterwards
    await clickButton("新建 Worker");
    await clickButton("启动 Worker");

    const createCallsAfterBlank = calls.filter(c => c.method === "thread.create");
    expect(createCallsAfterBlank).toHaveLength(2);
    expect(createCallsAfterBlank[1]!.params).toEqual(
      expect.objectContaining({
        target_node_id: "local",
        thread_kind: "direct",
        permission_mode: "auto",
      }),
    );
    expect(screen.getByRole("button", { name: "权限模式：帮我批准" }).getAttribute("data-permission-mode")).toBe("auto");
  });

  it("P1-C: never promises next-turn effect when thread.queue_list is pending or fails", async () => {
    const tPending = makeThread({ thread_id: "t-qpend", permission_mode: "full_access", last_seq: 2, status: "running" });
    const tFailed = makeThread({ thread_id: "t-qfail", permission_mode: "full_access", last_seq: 2, status: "running" });

    let resolvePendingQueue: ((result: { thread_id: string; items: [] }) => void) | null = null;
    await mountApp({
      threads: [tPending, tFailed],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => [
          makeEvent(thread_id, 1, "turn_started", { has_checkpoint: true }, "turn-1"),
          makeEvent(thread_id, 2, "user_message", { text: "Running in full_access" }, "turn-1"),
        ],
        "thread.queue_list": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t-qpend") {
            return new Promise<{ thread_id: string; items: [] }>(resolve => {
              resolvePendingQueue = resolve;
            });
          }
          if (thread_id === "t-qfail") {
            return new Error("queue lookup timeout");
          }
          return { thread_id, items: [] };
        },
      },
    });

    // 1. thread.queue_list is still pending -> switching to ask MUST NOT promise next-turn effect
    await clickButton("Codex · t-qpend");
    fireEvent.click(screen.getByRole("button", { name: "权限模式：完全访问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /请求批准/ }));
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    expect(
      screen.getByText("权限已切换为「请求批准」，仅对之后新发送的消息生效（已排队消息保留各自冻结权限）"),
    ).toBeTruthy();

    // Once thread.queue_list resolves with empty items, confirmed 0 -> now accurately shows next-turn effect
    await act(async () => {
      resolvePendingQueue?.({ thread_id: "t-qpend", items: [] });
    });
    expect(screen.getByText("权限已切换为「请求批准」，将在下一轮生效")).toBeTruthy();

    // 2. thread.queue_list fails with RPC error -> switching to ask MUST NOT promise next-turn effect
    await clickButton("Codex · t-qfail");
    fireEvent.click(screen.getByRole("button", { name: "权限模式：完全访问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /请求批准/ }));
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    expect(
      screen.getByText("权限已切换为「请求批准」，仅对之后新发送的消息生效（已排队消息保留各自冻结权限）"),
    ).toBeTruthy();
  });
});

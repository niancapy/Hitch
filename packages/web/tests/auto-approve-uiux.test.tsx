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

  return { calls, replies, push, socket };
}

async function clickButton(name: string | RegExp) {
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
    fireEvent.click(screen.getByRole("button", { name: "权限模式：每次询问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /自动放行/ }));
    expect(screen.getByRole("button", { name: "权限模式：自动放行" }).getAttribute("data-permission-mode")).toBe("auto");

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
    const createdPermBtn = screen.getByRole("button", { name: "权限模式：自动放行" });
    expect(createdPermBtn.getAttribute("data-permission-mode")).toBe("auto");
    expect(createdPermBtn.textContent).toContain("自动放行");

    // Starting a brand-new blank draft resets cleanly to default "ask" (blank draft was cleared after launch)
    await clickButton("新建对话");
    expect(screen.getByRole("button", { name: "权限模式：每次询问" }).getAttribute("data-permission-mode")).toBe("ask");
  });

  it("keeps permission_mode: auto when creating thread directly from blank draft send", async () => {
    const { calls } = await mountApp({
      replies: {
        "thread.create": ({ permission_mode }: { permission_mode?: PermissionMode }) =>
          makeThread({ thread_id: "t-direct-auto", permission_mode }),
        "thread.subscribe": [],
        "thread.prompt": "turn-1",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "权限模式：每次询问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /自动放行/ }));
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Run tests in workspace" } });
    await clickButton("发送");

    expect(calls).toContainEqual({
      method: "thread.create",
      params: expect.objectContaining({
        permission_mode: "auto",
      }),
    });
    expect(screen.getByRole("button", { name: "权限模式：自动放行" }).getAttribute("data-permission-mode")).toBe("auto");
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
    expect(screen.getByRole("button", { name: "权限模式：每次询问" }).getAttribute("data-permission-mode")).toBe("ask");
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to auto while turn-1 is running -> hint shows
    fireEvent.click(screen.getByRole("button", { name: "权限模式：每次询问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /自动放行/ }));
    expect(screen.getByText("权限已切换为「自动放行」，将在下一轮生效")).toBeTruthy();

    // Revert back to ask -> hint disappears
    fireEvent.click(screen.getByRole("button", { name: "权限模式：自动放行" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /每次询问/ }));
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();

    // Switch to auto again while running -> hint reappears
    fireEvent.click(screen.getByRole("button", { name: "权限模式：每次询问" }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /自动放行/ }));
    expect(screen.getByText("权限已切换为「自动放行」，将在下一轮生效")).toBeTruthy();

    // Turn 1 finishes -> hint disappears, but Composer retains auto selection
    push("event.thread_event", {
      event: makeEvent("t-mid", 3, "turn_completed", { final_text: "Done turn 1" }, "turn-1"),
    });
    expect(screen.queryByText(/将在下一轮生效/)).toBeNull();
    expect(screen.getByRole("button", { name: "权限模式：自动放行" }).getAttribute("data-permission-mode")).toBe("auto");

    // Send next turn -> carries permission_mode: "auto"
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Second turn with auto" } });
    await clickButton("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: {
        thread_id: "t-mid",
        text: "Second turn with auto",
        permission_mode: "auto",
      },
    });
  });

  it("displays auto-approve safety-boundary note in ThreadApprovalBar only for auto-mode threads and preserves legacy read_only default", async () => {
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

    const expectedBoundaryNote = "当前为工作区自动放行；该操作超出工作区范围或属于需人工确认的敏感/高危操作";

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

    // Legacy thread without permission_mode -> defaults to read_only (只读)
    await clickButton("Codex · t-legacy");
    const legacyPermBtn = screen.getByRole("button", { name: "权限模式：只读" });
    expect(legacyPermBtn.getAttribute("data-permission-mode")).toBe("read_only");
    expect(legacyPermBtn.textContent).toContain("只读");
  });
});

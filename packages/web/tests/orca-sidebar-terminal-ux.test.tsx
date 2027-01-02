import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  BotRecord,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  PtyKillResult,
  ThreadEvent,
  ThreadSummary,
} from "@hitch/protocol";
import { HitchRpcClient } from "@hitch/protocol";
import { App } from "../src/App";
import { ACTIVE_WORKSPACE_STORAGE_KEY, HOME_WORKSPACE_ID, WORKSPACE_TABS_STORAGE_KEY } from "../src/workspaceTabs";
import { openThreadInWorkspace } from "./testHelpers";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const baseSlot: NodeAgentSlotConfig = {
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

function makeSettings(overrides: Partial<NodeSettingsSnapshot> = {}): NodeSettingsSnapshot {
  return {
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "MacBook-Pro",
    os_arch: "darwin-aarch64",
    daemon_version: "2.0.0",
    config_revision: 4,
    worktree_root: "/Users/dev/worktrees",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 0,
    daily_api_cap_usd: 15,
    builtin_pi_providers: [],
    agent_configs: [
      { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true },
      { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: false },
      { ...baseSlot, adapter: { slot: "antigravity" }, label: "Antigravity", enabled: false },
      { ...baseSlot, adapter: { slot: "builtin_pi" }, label: "BuiltinPi", enabled: false },
      { ...baseSlot, adapter: { slot: "system_pi" }, label: "SystemPi", enabled: false },
    ],
    agent_probes: [],
    ...overrides,
  };
}

async function mountApp(options: {
  settings?: NodeSettingsSnapshot;
  threads?: ThreadSummary[];
  bots?: BotRecord[];
  projects?: ProjectSummary[];
  mounts?: ProjectMount[];
  terminals?: PtySessionSummary[];
  replies?: Record<string, unknown>;
  initialStorage?: Record<string, string>;
  onBackgroundPermission?: (request: import("@hitch/protocol").PermissionRequest) => void;
} = {}) {
  const storage = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ node_id: "local", display_name: "MacBook-Pro" }),
    }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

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
    "pty.list": options.terminals ?? [],
    "pty.kill": ({ pty_id }: { pty_id: string }) => ({ pty_id, exit_code: null }),
    "pty.detach": null,
    "profile.list": [],
    "project.list": options.projects ?? [],
    "mount.list": options.mounts ?? [],
    "board.issue_list": [],
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "group.list": [],
    "bot.list": options.bots ?? [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "orchestrator.tasks_list": ({ parent_thread_id }: { parent_thread_id: string }) => ({ parent_thread_id, hold: false, tasks: [], runs: [] }),
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        today_spent_usd: 0,
        daily_cap_usd: 15,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": { local_node_id: "local", local_display_name: "MacBook-Pro", servers: [], ssh_targets: [] },
    "node.settings_get": nodeSettings,
    "node.builtin_pi_providers_get": (params?: { target_node_id?: string }) => ({
      node_id: params?.target_node_id ?? "local",
      config_revision: 1,
      providers: [],
    }),
    "node.agents_probe": [],
    "agent.capabilities_refresh": { entries: [], degraded_slots: [] } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "thread.subscribe": [],
    "inbox.list": [],
    "inbox.list_proposals": [],
    "bot.binding_list": [],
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
        const body = value instanceof Error ? { error: { code: "code" in value ? value.code : -32603, message: value.message } } : { result: value };
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
      };
      if (result instanceof Promise) void result.then(respond);
      else respond(result);
    },
  };

  render(
    <App
      socketFactory={() => socket as unknown as WebSocket}
      onBackgroundPermission={options.onBackgroundPermission}
    />,
  );
  await act(async () => socket.onopen!());

  const push = (method: string, params: unknown) => {
    socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) });
  };

  return { calls, replies, socket, push, storage };
}

const group = {
  group_id: "oss", name: "开源项目群", description: "", members: [],
  last_hlc_key: "1", created_at_ms: 1, deleted: false,
};
const cli = {
  bot_id: "cli", name: "CLI-Bot", home_thread_id: null, host_node_id: "local",
  visible_nodes: ["local"], default_profile: "default", sleep_status: "awake",
  last_active_at_ms: 1, soul_sha256: "", memory_sha256: "", deleted: false, last_hlc_key: "1",
} satisfies BotRecord;
describe("Item 75-B: Orca sidebar, terminal UX, capability alert filtering & friendly Diff empty state", () => {
  it("suppresses capability degraded banner for disabled slots and shows a dismissible notice only for enabled degraded slots", async () => {
    // 1. All degraded slots are disabled -> ZERO alert banner
    await mountApp({
      replies: {
        "agent.capabilities_refresh": {
          entries: [],
          degraded_slots: ["antigravity", "builtin_pi", "claude", "system_pi"],
        } satisfies AgentCapabilitiesRefreshResult,
      },
    });
    expect(screen.queryByRole("alert")).toBeNull();
    cleanup();

    // 2. Mix of enabled (codex) and disabled (claude, antigravity) -> ONLY enabled Codex is shown, and dismissible
    await mountApp({
      replies: {
        "agent.capabilities_refresh": {
          entries: [],
          degraded_slots: ["codex", "claude", "antigravity"],
        } satisfies AgentCapabilitiesRefreshResult,
      },
    });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Codex");
    expect(alert.textContent).not.toContain("Claude");
    expect(alert.textContent).not.toContain("Antigravity");

    // Manual dismiss closes the notice
    fireEvent.click(within(alert).getByRole("button", { name: "关闭提示" }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders friendly empty state instead of red Internal error on Diff page when unbound to Git repo", async () => {
    const unboundThread: ThreadSummary = {
      thread_id: "t-unbound",
      origin_node_id: "local",
      trace_id: "tr-1",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: null,
      last_seq: 1,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const event: ThreadEvent = {
      thread_id: "t-unbound",
      turn_id: "turn-1",
      item_id: null,
      seq: 1,
      event_kind: "turn_completed",
      payload: { final_text: "hi" },
      created_at_ms: 1_700_000_000_000,
    };

    await mountApp({
      threads: [unboundThread],
      replies: {
        "thread.subscribe": [event],
        "workspace.diff": new Error("Internal error"),
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-unboun" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "查看 Diff" }));
    });

    expect(screen.getByText(/当前对话未绑定 Git 仓库，暂无代码变更/)).toBeTruthy();
    expect(screen.queryByText("Internal error")).toBeNull();
  });

  it("closes running sidebar terminal via right-click context menu and inline close button and calls pty.kill", async () => {
    const pty1: PtySessionSummary = {
      pty_id: "pty-a",
      title: "zsh",
      origin_node_id: "local",
      cwd: "/Users/dev/app",
      project_id: null,
      mount_id: null,
      running: true,
      exit_code: null,
      cols: 100,
      rows: 30,
      current_byte_offset: 0,
      session_kind: { kind: "plain_shell", shell_override: null },
    };
    const pty2: PtySessionSummary = {
      ...pty1,
      pty_id: "pty-b",
      title: "bash",
    };

    const { calls } = await mountApp({
      terminals: [pty1, pty2],
      initialStorage: {
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({
          [HOME_WORKSPACE_ID]: {
            tabs: [
              { id: "pty/pty-a", kind: "terminal", ptyId: "pty-a", title: "zsh" },
              { id: "pty/pty-b", kind: "terminal", ptyId: "pty-b", title: "bash" },
            ],
            activeTabId: "pty/pty-a",
          },
        }),
      },
      replies: {
        "pty.attach": ({ pty_id }: { pty_id: string }) => ({ ...(pty_id === "pty-a" ? pty1 : pty2), snapshot_base64: "" }),
      },
    });

    // Right-click pty-a in WorkspaceTabBar -> opens context menu -> click "关闭"
    const ptyABtn = screen.getByRole("button", { name: "zsh" });
    fireEvent.contextMenu(ptyABtn.closest(".ws-tab")!, { clientX: 60, clientY: 40 });
    const menu = screen.getByRole("menu");
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^关闭\s*(⌘W|Ctrl\+W)$/ }));
    });

    expect(calls).toContainEqual({ method: "pty.kill", params: { target_node_id: "local", pty_id: "pty-a" } });
    expect(screen.queryByRole("button", { name: "zsh" })).toBeNull();

    // Inline × close button on pty-b also kills and removes it
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 bash" }));
    });
    expect(calls).toContainEqual({ method: "pty.kill", params: { target_node_id: "local", pty_id: "pty-b" } });
    expect(screen.queryByRole("button", { name: "bash" })).toBeNull();
  });

  it("renders slim Orca sidebar (Projects -> Workspaces, without Bots section) in App", async () => {
    const project: ProjectSummary = {
      project_id: "p-hitch",
      name: "Hitch",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const mount: ProjectMount = {
      mount_id: "m-hitch",
      project_id: "p-hitch",
      node_id: "local",
      local_path: "/Users/dev/Hitch",
      role: "primary-dev",
      strategy_kind: "git_worktree",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };
    const thread: ThreadSummary = {
      thread_id: "t-hitch-1",
      origin_node_id: "local",
      trace_id: "tr-h",
      thread_kind: "direct",
      project_id: "p-hitch",
      mount_id: "m-hitch",
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/Users/dev/Hitch",
      last_seq: 0,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };

    await mountApp({ projects: [project], mounts: [mount], threads: [thread] });

    expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
    const projectRegion = screen.getByRole("region", { name: "项目 Hitch" });
    expect(within(projectRegion).getByRole("button", { name: "工作区 Hitch" })).toBeTruthy();
  });

  it("P0-1: starts cleanly when hitch.sidebar.prefs contains corrupted non-array/non-string fields", async () => {
    await mountApp({
      initialStorage: {
        "hitch.sidebar.prefs": JSON.stringify({
          botsExpanded: "corrupt",
          pinnedBotIds: { broken: 1 },
          unreadBotIds: null,
          mutedBotIds: 99,
          pinnedThreadIds: { bad: true },
          terminalCustomTitles: { "pty-1": 12345 },
          terminalColors: ["not-an-object"],
        }),
      },
    });
    expect(screen.getByRole("textbox", { name: "筛选项目与工作区" })).toBeTruthy();
  });

  it("P0-2: cross-thread right-click Handoff locks target thread B and blocks submission if B fails to subscribe (never submits A)", async () => {
    const threadA: ThreadSummary = {
      thread_id: "t-a",
      origin_node_id: "local",
      trace_id: "tr-a",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/repo-a",
      last_seq: 1,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const threadB: ThreadSummary = {
      ...threadA,
      thread_id: "t-b",
      trace_id: "tr-b",
      workspace_path: "/repo-b",
    };

    let subBAttempts = 0;
    const { calls } = await mountApp({
      threads: [threadA, threadB],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t-b") {
            subBAttempts += 1;
            // First subscribe opens t-b as a tab; subsequent Handoff cold-sync subscribe fails.
            if (subBAttempts > 1) return new Error("subscribe B failed");
          }
          return [];
        },
        "thread.handoff": {
          from_thread_id: "t-a",
          to_thread_id: "t-new",
          to_node_id: "local",
          to_adapter: { slot: "codex" },
          handoff_context: {
            from_thread_id: "t-a",
            from_node_id: "local",
            from_adapter: { slot: "codex" },
            goal_summary: "g",
            completed_steps: [],
            touched_files: [],
            diff_excerpt: null,
            next_instruction: null,
          },
        },
      },
    });

    // Open Thread A and Thread B as tabs, then select Thread A
    openThreadInWorkspace("Codex · t-b");
    await act(async () => {});
    openThreadInWorkspace("Codex · t-a");
    await act(async () => {});

    // Right-click Thread B tab and choose "换引擎接力"
    const tabB = screen.getByRole("button", { name: "Codex · t-b" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tabB, { clientX: 80, clientY: 40 });
    const menu = screen.getByRole("menu");
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: "换引擎接力" }));
    });

    // Either dialog shows error with disabled submit button, or error is reported and submit is blocked
    const dialog = screen.queryByRole("dialog");
    if (dialog) {
      const submitBtn = within(dialog).getByRole("button", { name: "开始接力" }) as HTMLButtonElement;
      expect(submitBtn.disabled).toBe(true);
      await act(async () => {
        fireEvent.click(submitBtn);
      });
    }
    expect(screen.getAllByRole("alert").some(el => el.textContent?.includes("subscribe B failed"))).toBe(true);
    expect(calls.filter(c => c.method === "thread.handoff")).toHaveLength(0);

    // Clean first mount, fix B subscription -> right-click B handoff must submit thread_id: "t-b" (not "t-a")
    cleanup();
    const { calls: okCalls } = await mountApp({
      threads: [threadA, threadB],
      replies: {
        "thread.subscribe": [],
        "thread.list": [threadA, threadB, { ...threadB, thread_id: "t-new" }],
        "thread.handoff": {
          from_thread_id: "t-b",
          to_thread_id: "t-new",
          to_node_id: "local",
          to_adapter: { slot: "codex" },
          handoff_context: {
            from_thread_id: "t-b",
            from_node_id: "local",
            from_adapter: { slot: "codex" },
            goal_summary: "g",
            completed_steps: [],
            touched_files: [],
            diff_excerpt: null,
            next_instruction: null,
          },
        },
      },
    });
    openThreadInWorkspace("Codex · t-b");
    await act(async () => {});
    openThreadInWorkspace("Codex · t-a");
    await act(async () => {});
    const okTabB = screen.getByRole("button", { name: "Codex · t-b" }).closest(".ws-tab")!;
    fireEvent.contextMenu(okTabB, { clientX: 80, clientY: 40 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "换引擎接力" }));
    });
    const okDialog = within(screen.getByRole("dialog"));
    await act(async () => {
      fireEvent.click(okDialog.getByRole("button", { name: "开始接力" }));
    });
    const handoffCall = okCalls.find(c => c.method === "thread.handoff");
    expect(handoffCall).toBeTruthy();
    expect((handoffCall!.params as { thread_id: string }).thread_id).toBe("t-b");
  });

  it("P1-1: clicking '+' on a remote project atomically switches target node, workspace path, and project_id for thread.create", async () => {
    const remoteSettings = makeSettings({
      node_id: "remote-1",
      display_name: "Dev-Remote",
      worktree_root: "/srv/worktrees",
    });
    const remoteProject: ProjectSummary = {
      project_id: "proj-remote",
      name: "remote-repo",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const remoteMount: ProjectMount = {
      mount_id: "m-remote",
      project_id: "proj-remote",
      node_id: "remote-1",
      local_path: "/srv/repos/remote-repo",
      role: "primary-dev",
      strategy_kind: "git_worktree",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };

    const { calls } = await mountApp({
      projects: [remoteProject],
      mounts: [remoteMount],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [{ node_id: "remote-1", display_name: "Dev-Remote", online: true, latency_ms: 12 }],
          ssh_targets: [],
        },
        "node.settings_get": ({ target_node_id }: { target_node_id?: string }) =>
          target_node_id === "remote-1" ? remoteSettings : makeSettings(),
        "thread.create": (params: Record<string, unknown>) => ({
          thread_id: "t-created-remote",
          origin_node_id: params.target_node_id,
          trace_id: "tr-new",
          thread_kind: "direct",
          project_id: params.project_id ?? null,
          issue_id: null,
          bot_id: null,
          adapter: params.adapter,
          workspace_path: params.workspace_path ?? null,
          last_seq: 0,
          status: "idle",
          created_at_ms: 1_700_000_000_000,
          updated_at_ms: 1_700_000_000_000,
        }),
        "thread.subscribe": [],
        "thread.prompt": "turn-1",
      },
    });

    // Select remote workspace and click 新建 Agent 对话
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区 remote-repo" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    });

    // Type prompt and send
    const composerInput = screen.getByRole("textbox", { name: "消息" });
    fireEvent.change(composerInput, { target: { value: "hello remote project" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    });

    const createCall = calls.find(c => c.method === "thread.create");
    expect(createCall).toBeTruthy();
    expect(createCall!.params).toEqual(
      expect.objectContaining({
        target_node_id: "remote-1",
        workspace_path: "/srv/repos/remote-repo",
        project_id: "proj-remote",
        mount_id: "m-remote",
        adapter: { slot: "codex" },
        permission_mode: "ask",
      }),
    );

    // P1-1: When backend rejects remote thread.create (e.g. 404 Unknown target node), surface error and preserve draft for retry
    cleanup();
    const { calls: rejectCalls } = await mountApp({
      projects: [remoteProject],
      mounts: [remoteMount],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [{ node_id: "remote-1", display_name: "Dev-Remote", online: true, latency_ms: 12 }],
          ssh_targets: [],
        },
        "node.settings_get": ({ target_node_id }: { target_node_id?: string }) =>
          target_node_id === "remote-1" ? remoteSettings : makeSettings(),
        "thread.create": () => new Error("Unknown target node"),
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区 remote-repo" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    });

    const retryComposer = screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
    fireEvent.change(retryComposer, { target: { value: "retry remote prompt" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    });

    expect(rejectCalls.some(c => c.method === "thread.create")).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("Unknown target node");
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).value).toBe("retry remote prompt");
    expect(screen.getByRole("button", { name: "新对话" })).toBeTruthy();
  });

  it("P1-2: keeps terminal and shows error when pty.kill fails, and safely falls back without blank screen when closing active terminal", async () => {
    const pty1: PtySessionSummary = {
      pty_id: "pty-fail",
      title: "zsh",
      origin_node_id: "local",
      cwd: "/Users/dev/app",
      project_id: null,
      mount_id: null,
      running: true,
      exit_code: null,
      cols: 100,
      rows: 30,
      current_byte_offset: 0,
      session_kind: { kind: "plain_shell", shell_override: null },
    };

    const { replies } = await mountApp({
      terminals: [pty1],
      initialStorage: {
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({
          [HOME_WORKSPACE_ID]: {
            tabs: [{ id: "pty/pty-fail", kind: "terminal", ptyId: "pty-fail", title: "zsh" }],
            activeTabId: "pty/pty-fail",
          },
        }),
      },
      replies: {
        "pty.attach": { ...pty1, snapshot_base64: "" },
        "pty.kill": new Error("kill permission denied"),
      },
    });

    // Activate pty-fail
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "zsh" }));
    });

    // Attempt close -> pty.kill fails -> entry MUST stay and error alert MUST appear
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 zsh" }));
    });
    expect(screen.getByRole("button", { name: "zsh" })).toBeTruthy();
    expect(screen.getAllByRole("alert").some(el => el.textContent?.includes("kill permission denied"))).toBe(true);

    // Now allow pty.kill to succeed -> closes and falls back cleanly to valid empty state (never blank)
    replies["pty.kill"] = { pty_id: "pty-fail", exit_code: null };
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 zsh" }));
    });
    expect(screen.queryByRole("button", { name: "zsh" })).toBeNull();
    expect(screen.getByRole("button", { name: "新建 Agent 对话" })).toBeTruthy();
  });

  it("P1-4: Ctrl+, closes an open context menu while navigating to Settings", async () => {
    const threadA: ThreadSummary = {
      thread_id: "t-ctx",
      origin_node_id: "local",
      trace_id: "tr-ctx",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: null,
      last_seq: 0,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    await mountApp({ threads: [threadA] });
    openThreadInWorkspace("Codex · t-ctx");
    await act(async () => {});
    const tab = screen.getByRole("button", { name: "Codex · t-ctx" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tab, { clientX: 50, clientY: 40 });
    expect(screen.getByRole("menu")).toBeTruthy();

    await act(async () => {
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("P1-5: surfaces real Internal error on bound repo Diff and navigates '前往绑定' to new blank draft with directory selector", async () => {
    const boundThread: ThreadSummary = {
      thread_id: "t-bound",
      origin_node_id: "local",
      trace_id: "tr-b",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/Users/dev/real-git-repo",
      last_seq: 1,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const unboundThread: ThreadSummary = {
      ...boundThread,
      thread_id: "t-unbound-nav",
      workspace_path: null,
    };
    const ev: ThreadEvent = {
      thread_id: "t-bound",
      turn_id: "turn-1",
      item_id: null,
      seq: 1,
      event_kind: "turn_completed",
      payload: { final_text: "done" },
      created_at_ms: 1_700_000_000_000,
    };

    await mountApp({
      threads: [boundThread, unboundThread],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => [{ ...ev, thread_id }],
        "workspace.diff": new Error("Internal error"),
      },
    });

    // 1. Bound thread hitting Internal error -> MUST show alert with Internal error, NOT unbound Git empty state
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-bound" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "查看 Diff" }));
    });
    expect(screen.getByRole("alert").textContent).toContain("Internal error");
    expect(screen.queryByText(/当前对话未绑定 Git 仓库/)).toBeNull();

    // 2. Unbound thread -> Studio Inspector DiffEmptyState -> click bind button -> MUST switch to new blank draft with workspace selector
    openThreadInWorkspace("Codex · t-unboun");
    await act(async () => {});
    await act(async () => {
      fireEvent.mouseDown(screen.getByRole("tab", { name: "Git 更改" }), { button: 0 });
    });
    const bindBtn = screen.getByRole("button", { name: /前往.*绑定/ });
    await act(async () => {
      fireEvent.click(bindBtn);
    });
    // Blank draft exposes directory selector button in Composer ("选择工作目录" / workspace selector)
    expect(screen.getByRole("button", { name: /选择工作目录|工作目录/ })).toBeTruthy();
  });

  it("P1-6: thread menu includes 查看变更 and surfaces clipboard copy error", async () => {
    const thread: ThreadSummary = {
      thread_id: "t-bot-home",
      origin_node_id: "local",
      trace_id: "tr-bot",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/Users/dev/bot-repo",
      last_seq: 1,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };

    await mountApp({
      threads: [thread],
      replies: {
        "thread.subscribe": [
          {
            thread_id: "t-bot-home",
            turn_id: "turn-1",
            item_id: null,
            seq: 1,
            event_kind: "turn_completed",
            payload: { final_text: "ok" },
            created_at_ms: 1_700_000_000_000,
          },
        ],
        "workspace.diff": [],
      },
    });

    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.stubGlobal("navigator", {
      clipboard: {
        writeText: vi.fn().mockRejectedValue(new Error("clipboard denied")),
      },
    });

    // 1. Thread tab context menu has "查看变更" and opens Diff page
    openThreadInWorkspace("Codex · t-bot-ho");
    await act(async () => {});
    const threadTab = screen.getByRole("button", { name: "Codex · t-bot-ho" }).closest(".ws-tab")!;
    fireEvent.contextMenu(threadTab, { clientX: 60, clientY: 40 });
    const threadMenu = screen.getByRole("menu");
    expect(within(threadMenu).getByRole("menuitem", { name: "查看变更" })).toBeTruthy();

    // 2. Clipboard copy failure surfaces alert instead of silent swallow
    await act(async () => {
      fireEvent.click(within(threadMenu).getByRole("menuitem", { name: "复制会话 ID" }));
    });
    expect(screen.getByRole("alert").textContent).toContain("clipboard denied");
  });

  it("Final race 1: cross-node A->B right-click handoff uses newly committed B snapshot instead of stale snapshotRef", async () => {
    const remoteSettings = makeSettings({
      node_id: "remote-1",
      display_name: "Dev-Remote",
      worktree_root: "/srv/worktrees",
    });
    const threadA: ThreadSummary = {
      thread_id: "t-loc-a",
      origin_node_id: "local",
      trace_id: "tr-a",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/repo-a",
      last_seq: 1,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const threadB: ThreadSummary = {
      ...threadA,
      thread_id: "t-rem-b",
      origin_node_id: "remote-1",
      trace_id: "tr-b",
      workspace_path: "/srv/repo-b",
    };

    const { calls } = await mountApp({
      threads: [threadA, threadB],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [
            {
              node_id: "remote-1",
              alias: "Dev-Remote",
              endpoint_url: "http://remote-1:9400",
              online: true,
              latency_ms: 12,
              daemon_version: "2.0.0",
            },
          ],
          ssh_targets: [],
        },
        "node.settings_get": (params?: { target_node_id?: string }) =>
          params?.target_node_id === "remote-1" ? remoteSettings : makeSettings(),
        "thread.subscribe": [],
        "thread.list": [threadA, threadB, { ...threadB, thread_id: "t-new-h" }],
        "thread.handoff": {
          from_thread_id: "t-rem-b",
          to_thread_id: "t-new-h",
          to_node_id: "remote-1",
          to_adapter: { slot: "codex" },
          handoff_context: {
            from_thread_id: "t-rem-b",
            from_node_id: "remote-1",
            from_adapter: { slot: "codex" },
            goal_summary: "handoff remote B",
            completed_steps: [],
            touched_files: [],
            diff_excerpt: null,
            next_instruction: null,
          },
        },
      },
    });

    // 1. Open both tabs, select local thread A so snapshotRef is locked to "local"
    openThreadInWorkspace("Codex · t-rem-b");
    await act(async () => {});
    openThreadInWorkspace("Codex · t-loc-a");
    await act(async () => {});

    // 2. Right-click remote thread B tab and open Handoff dialog
    const tabB = screen.getByRole("button", { name: "Codex · t-rem-b" }).closest(".ws-tab")!;
    fireEvent.contextMenu(tabB, { clientX: 80, clientY: 40 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "换引擎接力" }));
    });

    // 3. Must NOT report stale "设备状态未就绪" error and submit button MUST be enabled
    expect(screen.queryByText(/目标会话所属设备状态未就绪/)).toBeNull();
    const dialog = screen.getByRole("dialog");
    const submitBtn = within(dialog).getByRole("button", { name: "开始接力" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(false);

    // 4. Submitting handoff targets thread B
    await act(async () => {
      fireEvent.click(submitBtn);
    });
    const handoffCall = calls.find(c => c.method === "thread.handoff");
    expect(handoffCall).toBeTruthy();
    expect((handoffCall!.params as { thread_id: string }).thread_id).toBe("t-rem-b");
  });

  it("Final race 2: late remote project '+' prepareNodeLoad does not overwrite snapshot when user returns to an open local tab", async () => {
    const remoteSettings = makeSettings({
      node_id: "remote-1",
      display_name: "Dev-Remote",
      worktree_root: "/srv/worktrees",
    });
    const localThread: ThreadSummary = {
      thread_id: "t-local-open",
      origin_node_id: "local",
      trace_id: "tr-local",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/Users/dev/local-repo",
      last_seq: 1,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const remoteProject: ProjectSummary = {
      project_id: "proj-remote-slow",
      name: "remote-slow-repo",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const remoteMount: ProjectMount = {
      mount_id: "m-remote-slow",
      project_id: "proj-remote-slow",
      node_id: "remote-1",
      local_path: "/srv/repos/remote-slow-repo",
      role: "primary-dev",
      strategy_kind: "git_worktree",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };

    let resolveRemoteSettings!: (value: NodeSettingsSnapshot) => void;
    const remoteSettingsPromise = new Promise<NodeSettingsSnapshot>(resolve => {
      resolveRemoteSettings = resolve;
    });

    const { calls } = await mountApp({
      threads: [localThread],
      projects: [remoteProject],
      mounts: [remoteMount],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [
            {
              node_id: "remote-1",
              alias: "Dev-Remote",
              endpoint_url: "http://remote-1:9400",
              online: true,
              latency_ms: 15,
              daemon_version: "2.0.0",
            },
          ],
          ssh_targets: [],
        },
        "node.settings_get": (params?: { target_node_id?: string }) =>
          params?.target_node_id === "remote-1" ? remoteSettingsPromise : makeSettings(),
        "thread.subscribe": [
          {
            thread_id: "t-local-open",
            turn_id: "turn-0",
            item_id: null,
            seq: 1,
            event_kind: "turn_completed",
            payload: { final_text: "local ready" },
            created_at_ms: 1_700_000_000_000,
          },
        ],
        "thread.prompt": "turn-local-2",
      },
    });

    // 1. Open local thread tab in Home
    openThreadInWorkspace("Codex · t-local-");
    await act(async () => {});
    const tabsNav = screen.getByRole("navigation", { name: "会话标签" });
    const localTabBtn = within(tabsNav).getByRole("button", { name: /^Codex · t-local-/ });
    expect(localTabBtn.getAttribute("aria-pressed")).toBe("true");

    // 2. Right-click remote workspace -> 新建 Agent 对话 -> remote prepareNodeLoad starts and stays in-flight
    const remoteWsRow = screen.getByRole("button", { name: "工作区 remote-slow-repo" }).closest(".orca-workspace-row")!;
    fireEvent.contextMenu(remoteWsRow, { clientX: 60, clientY: 160 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "新建 Agent 对话" }));
    });
    expect(screen.getByText("正在切换目标设备…")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).disabled).toBe(true);

    // 3. While remote load is pending, user clicks back on Home workspace to return to open local tab
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Home/ }));
    });

    // 4. BEFORE remote snapshot resolves, returning to local tab MUST immediately unlock input and allow sending
    expect(screen.queryByText("正在切换目标设备…")).toBeNull();
    const homeTabsNav = screen.getByRole("navigation", { name: "会话标签" });
    expect(within(homeTabsNav).getByRole("button", { name: /^Codex · t-local-/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("local");
    const composerInput = screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement;
    expect(composerInput.disabled).toBe(false);
    fireEvent.change(composerInput, { target: { value: "continue on local" } });
    const sendBtn = screen.getByRole("button", { name: "发送" }) as HTMLButtonElement;
    expect(sendBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(sendBtn);
    });
    const promptCall = calls.find(c => c.method === "thread.prompt");
    expect(promptCall).toBeTruthy();
    expect((promptCall!.params as { thread_id: string }).thread_id).toBe("t-local-open");
    expect(calls.filter(c => c.method === "thread.create")).toHaveLength(0);

    // 5. Late remote snapshot resolves after user already returned and sent on local tab -> MUST NOT overwrite local state
    await act(async () => {
      resolveRemoteSettings(remoteSettings);
      await Promise.resolve();
    });

    expect(within(screen.getByRole("navigation", { name: "会话标签" })).getByRole("button", { name: /^Codex · t-local-/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: /^目标设备/ }).getAttribute("data-node-id")).toBe("local");
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).disabled).toBe(false);
    expect(calls.filter(c => c.method === "thread.create")).toHaveLength(0);
  });

  it("Final race 2b: uncancelled remote project '+' prepareNodeLoad shows loading and surfaces errors while unlocking composer", async () => {
    const remoteProject: ProjectSummary = {
      project_id: "proj-remote-err",
      name: "remote-err-repo",
      conventions_path: null,
      max_auto_cycles: 3,
      verify_commands: [],
      mount_count: 1,
      active_issue_count: 0,
      last_hlc_key: "1",
    };
    const remoteMount: ProjectMount = {
      mount_id: "m-remote-err",
      project_id: "proj-remote-err",
      node_id: "remote-1",
      local_path: "/srv/repos/remote-err-repo",
      role: "primary-dev",
      strategy_kind: "git_worktree",
      worktree_include: [],
      setup_commands: [],
      verify_commands: [],
      deleted: false,
      last_hlc_key: "1",
    };

    let resolveRemoteSettings!: (value: NodeSettingsSnapshot | Error) => void;
    const remoteSettingsPromise = new Promise<NodeSettingsSnapshot | Error>(resolve => {
      resolveRemoteSettings = resolve;
    });

    await mountApp({
      projects: [remoteProject],
      mounts: [remoteMount],
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "MacBook-Pro",
          servers: [
            {
              node_id: "remote-1",
              alias: "Dev-Remote",
              endpoint_url: "http://remote-1:9400",
              online: true,
              latency_ms: 15,
              daemon_version: "2.0.0",
            },
          ],
          ssh_targets: [],
        },
        "node.settings_get": (params?: { target_node_id?: string }) =>
          params?.target_node_id === "remote-1" ? remoteSettingsPromise : makeSettings(),
      },
    });

    // Open a local draft first so Composer is mounted; P0-1 keeps us on local if remote load fails
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    });

    const remoteErrRow = screen.getByRole("button", { name: "工作区 remote-err-repo" }).closest(".orca-workspace-row")!;
    fireEvent.contextMenu(remoteErrRow, { clientX: 60, clientY: 160 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "新建 Agent 对话" }));
    });
    expect(screen.getByText("正在切换目标设备…")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).disabled).toBe(true);

    await act(async () => {
      resolveRemoteSettings(new Error("remote node unreachable"));
      await Promise.resolve();
    });

    expect(screen.queryByText("正在切换目标设备…")).toBeNull();
    expect(screen.getAllByRole("alert").some(el => el.textContent?.includes("remote node unreachable"))).toBe(true);
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).disabled).toBe(false);
  });

  it("Final race 3: switching to a terminal while its background pty.kill is in flight still falls back to a valid visible pane", async () => {
    const ptyZsh: PtySessionSummary = {
      pty_id: "pty-zsh",
      title: "zsh",
      origin_node_id: "local",
      cwd: "/Users/dev/app",
      project_id: null,
      mount_id: null,
      running: true,
      exit_code: null,
      cols: 100,
      rows: 30,
      current_byte_offset: 0,
      session_kind: { kind: "plain_shell", shell_override: null },
    };
    const ptyBash: PtySessionSummary = {
      ...ptyZsh,
      pty_id: "pty-bash",
      title: "bash",
    };

    let resolveKillZsh!: (value: PtyKillResult) => void;
    const killZshPromise = new Promise<PtyKillResult>(resolve => {
      resolveKillZsh = resolve;
    });

    await mountApp({
      terminals: [ptyZsh, ptyBash],
      initialStorage: {
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({
          [HOME_WORKSPACE_ID]: {
            tabs: [
              { id: "pty/pty-zsh", kind: "terminal", ptyId: "pty-zsh", title: "zsh" },
              { id: "pty/pty-bash", kind: "terminal", ptyId: "pty-bash", title: "bash" },
            ],
            activeTabId: "pty/pty-bash",
          },
        }),
      },
      replies: {
        "pty.attach": ({ pty_id }: { pty_id: string }) => ({
          ...(pty_id === "pty-zsh" ? ptyZsh : ptyBash),
          snapshot_base64: "",
        }),
        "pty.kill": ({ pty_id }: { pty_id: string }) => (pty_id === "pty-zsh" ? killZshPromise : null),
      },
    });

    // 1. Both zsh and bash tabs open, bash active
    const tabsNav = screen.getByRole("navigation", { name: "会话标签" });
    expect(within(tabsNav).getByRole("button", { name: "bash" }).getAttribute("aria-pressed")).toBe("true");

    // 2. Close zsh in the background while bash is active -> pty.kill(pty-zsh) is in flight
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭 zsh" }));
    });

    // 3. Before pty.kill resolves, user switches active tab from bash to zsh
    await act(async () => {
      fireEvent.click(within(tabsNav).getByRole("button", { name: "zsh" }));
    });
    expect(within(tabsNav).getByRole("button", { name: "zsh" }).getAttribute("aria-pressed")).toBe("true");

    // 4. pty.kill(pty-zsh) finishes -> MUST read latest selected id/terminals and fall back to bash (never 0 visible panes)
    await act(async () => {
      resolveKillZsh({ pty_id: "pty-zsh", exit_code: null });
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: "zsh" })).toBeNull();
    const visiblePanes = Array.from(document.querySelectorAll(".session-pane")).filter(
      el => !(el as HTMLElement).hidden,
    );
    expect(visiblePanes.length).toBeGreaterThan(0);
    expect(visiblePanes[0]!.getAttribute("aria-label")).toContain("bash");
    expect(within(tabsNav).getByRole("button", { name: "bash" }).getAttribute("aria-pressed")).toBe("true");
  });
});

describe("sidebar session lifecycle", () => {
  const chat: ThreadSummary = {
    thread_id: "chat", origin_node_id: "local", trace_id: "trace", thread_kind: "direct",
    project_id: null, issue_id: null, bot_id: null, adapter: { slot: "codex" }, workspace_path: null,
    last_seq: 1, status: "idle", created_at_ms: 1, updated_at_ms: 1,
  };
  const shell: PtySessionSummary = {
    pty_id: "p", title: "shell", origin_node_id: "local", cwd: "/home", project_id: null,
    mount_id: null, running: true, exit_code: null, cols: 80, rows: 24, current_byte_offset: 0,
    session_kind: { kind: "plain_shell", shell_override: null },
  };
  const exited = { ...shell, running: false, exit_code: 0 };
  const button = (name: string) => screen.getByRole("button", { name });
  const click = (name: string) => act(async () => { fireEvent.click(button(name)); });
  const choose = (name: string) => act(async () => { fireEvent.click(screen.getByRole("menuitem", { name })); });
  function menu(name: string) {
    fireEvent.contextMenu(button(name));
    return within(screen.getByRole("menu")).getAllByRole("menuitem").map(b => b.textContent);
  }

  describe("workspace handoff", () => {
    const project: ProjectSummary = { project_id: "repo", name: "Repo", conventions_path: null,
      max_auto_cycles: 3, verify_commands: [], mount_count: 2, active_issue_count: 0, last_hlc_key: "1" };
    const mount: ProjectMount = { mount_id: "here", project_id: "repo", node_id: "local", local_path: "/source",
      role: "primary-dev", strategy_kind: "git_worktree", worktree_include: [], setup_commands: [],
      verify_commands: [], last_hlc_key: "1", deleted: false };
    const remote = { ...mount, mount_id: "there", node_id: "remote", local_path: "/dest" };
    const hosts = { servers: [{ node_id: "remote", alias: "Lab", online: true },
      { node_id: "away", alias: "Away", online: false }], ssh_targets: [] };
    const remoteNode = makeSettings({ node_id: "remote", display_name: "Lab", agent_configs: [
      { ...baseSlot, label: "Lab Codex" },
      { ...baseSlot, adapter: { slot: "custom_acp", slot_id: "only" }, label: "ACP only" },
      { ...baseSlot, adapter: { slot: "claude" }, enabled: false, label: "Disabled" },
    ] });
    const setup = {
      projects: [project], threads: [chat], mounts: [mount, remote], terminals: [shell],
      replies: {
        "hosts.list": hosts, "pty.attach": { ...shell, snapshot_base64: "" },
        "pty.list": ({ target_node_id }: { target_node_id: string }) => target_node_id === "local" ? [shell] : [],
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
          target_node_id === "remote" ? remoteNode : makeSettings(),
        "agent.capabilities_refresh": ({ node_id }: { node_id: string }) => ({
          entries: [{ adapter_slot: "codex", models: [node_id + "-fast"], reasoning_efforts: ["high"],
            authority: "live", stale_reason: null, probed_at_ms: 1 }], degraded_slots: [],
        }),
      },
    };
    const dialog = () => within(screen.getByRole("dialog", { name: "交接" }));
    const change = (name: string, value: string) => act(async () => {
      fireEvent.change(dialog().getByLabelText(name), { target: { value } });
    });
    const top = () => document.querySelector<HTMLButtonElement>(".ws-tabbar button[aria-label=交接]");
    const submit = () => dialog().getByRole<HTMLButtonElement>("button", { name: "确认交接" });
    const excerpt = "从终端摘录近期输出";

    it("keeps drafts out and locks the origin for every opened and unopened sidebar session", async () => {
      const { calls } = await mountApp(setup);
      expect(top()?.disabled ?? true).toBe(true);
      await click("新建 Agent 对话");
      expect(top()?.disabled ?? true).toBe(true);
      for (const [name, kind] of [["Codex · chat", "对话"], ["shell", "终端"]]) {
        for (const prefix of ["打开会话 ", "切换到 "]) {
          menu(prefix + name);
          await choose("交接…");
          expect(dialog().getByText(kind + " · MacBook-Pro · " + name)).toBeTruthy();
          await click("取消");
          if (prefix === "打开会话 ") await click(prefix + name);
        }
        expect(top()?.disabled).toBe(false);
        expect(top()!.closest("nav")).toBeNull();
        await click("交接");
        expect(dialog().getByText(kind + " · MacBook-Pro · " + name)).toBeTruthy();
        await click("取消");
      }
      expect(calls.some(c => c.method === "pty.export_excerpt")).toBe(false);
    });

    it.each([
      ["chat", "chat", "local"], ["chat", "tui", "remote"],
      ["terminal", "chat", "remote"], ["terminal", "tui", "local"],
      ["chat", "chat", "remote"], ["chat", "tui", "local"],
      ["terminal", "chat", "local"], ["terminal", "tui", "remote"],
    ])("opens %s → %s on %s and follows both directions", async (kind, to, node) => {
      const cross = node === "remote";
      const dest = { origin_node_id: node, mount_id: cross ? "there" : "here", project_id: "repo" };
      const targetChat = { ...chat, ...dest, thread_id: cross ? "chat_local_remote_b" : "target" };
      const targetTui = { ...shell, ...dest, pty_id: "new", title: "Next TUI", session_kind: {
        kind: "agent_tui_worker", adapter: { slot: "codex" }, model: null, effort: null, extra_args: [] } };
      const source = kind === "chat" ? { kind, thread_id: "chat" } : { kind, pty_id: "p", origin_node_id: "local" };
      const originTitle = kind === "chat" ? "Codex · chat" : "shell";
      const peerTitle = to === "tui" ? "Next TUI" : cross ? "Codex · chat_loc" : "Codex · target";
      let created = false;
      const { calls, push, storage } = await mountApp({ ...setup, replies: { ...setup.replies,
        "thread.list": () => created && to === "chat" ? [chat, targetChat] : [chat],
        "pty.list": ({ target_node_id }: { target_node_id: string }) =>
          [...target_node_id === "local" ? [shell] : [], ...created && to === "tui" && target_node_id === node ? [targetTui] : []],
        "pty.attach": ({ pty_id }: { pty_id: string }) => ({ ...pty_id === "p" ? shell : targetTui, snapshot_base64: "" }),
        "workspace.handoff": ({ handoff_id }: { handoff_id: string }) => {
          created = true;
          return { handoff_id, source, from_node_id: "local", to_node_id: node, to_adapter: { slot: "codex" },
            target_kind: to, handoff_context: { goal_summary: "private brief", source_label: "source",
              completed_steps: [], touched_files: [] },
            ...to === "chat" ? { to_thread_id: targetChat.thread_id } :
              { to_pty_id: "new", requires_manual_copy: true, brief_path: "handoff-briefs/brief-test.md" } };
        },
      } });
      await click("打开会话 " + originTitle);
      await click("交接");
      expect(dialog().getByRole<HTMLOptionElement>("option", { name: /Away.*离线/ }).disabled).toBe(true);
      expect(dialog().getByLabelText<HTMLSelectElement>("目标设备").value).toBe("local");
      if (cross) {
        await change("目标设备", "remote");
        expect(dialog().getByLabelText("目标引擎").textContent).toContain("ACP only");
      }
      if (to === "tui") await click("终端（TUI）");
      if (cross && to === "tui") expect(dialog().getByLabelText("目标引擎").textContent).toBe("Lab Codex");
      expect(dialog().getByLabelText<HTMLSelectElement>("目标挂载目录").value).toBe(dest.mount_id);
      await change("模型", node + "-fast");
      await change("推理档位", "high");
      await change("交接简报", "private brief");
      await click("确认交接");
      expect(calls.find(c => c.method === "workspace.handoff")?.params).toEqual({
        source, target_kind: to, target_node_id: node, target_mount_id: dest.mount_id,
        target_adapter: { slot: "codex" }, model: node + "-fast", effort: "high", confirmed_brief: "private brief",
        handoff_id: expect.stringMatching(/^[\w-]+$/),
      });
      expect(button(peerTitle).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("region", { name: /标签页栏/ }).getAttribute("aria-label")).toContain(cross ? "dest" : "source");
      if (to === "tui") {
        expect(screen.getByText(/handoff-briefs\/brief-test.md/)).toBeTruthy();
        expect(button("复制简报路径")).toBeTruthy();
      }
      expect([...storage.values()].join()).not.toContain("private brief");
      const back = "交接自 MacBook-Pro · " + originTitle;
      const forward = "已交接至 " + (cross ? "Lab" : "MacBook-Pro") + " · " + peerTitle;
      await click(back);
      expect(button(originTitle).getAttribute("aria-pressed")).toBe("true");
      await click(forward);
      expect(button(peerTitle).getAttribute("aria-pressed")).toBe("true");
      await act(async () => kind === "chat"
        ? push("event.thread_deleted", { origin_node_id: "local", thread_id: "chat" })
        : push("event.pty_removed", { origin_node_id: "local", pty_id: "p" }));
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /交接自.*已删除/ }).disabled).toBe(true);
      expect(calls.some(c => c.method === "pty.kill" || c.method === "pty.write_input")).toBe(false);
    });

    it("only exports on demand, discards on cancel and retries the confirmed edit with the same ID", async () => {
      const { calls, replies, storage } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.export_excerpt": { origin_node_id: "local", pty_id: "p", excerpt: "private tail", truncated: true, touched_files: [] },
        "workspace.handoff": new Error("timeout"),
      } });
      const open = async () => { menu("打开会话 shell"); await choose("交接…"); };
      await open();
      expect(submit().disabled).toBe(true);
      expect(calls.some(c => c.method === "pty.export_excerpt")).toBe(false);
      await click(excerpt);
      expect(calls.at(-1)).toEqual({ method: "pty.export_excerpt", params: { target_node_id: "local", pty_id: "p" } });
      expect(dialog().getByText(/已截断，仅含近期片段/)).toBeTruthy();
      expect(dialog().getByDisplayValue("private tail")).toBeTruthy();
      await click("取消");
      await open();
      expect(dialog().getByLabelText<HTMLTextAreaElement>("交接简报").value).toBe("");
      expect([...storage.values()].join()).not.toContain("private tail");
      await click(excerpt);
      await change("交接简报", "approved");
      await click("确认交接");
      replies["workspace.handoff"] = Object.assign(new Error("Target mount is leased by another run"), { code: 409 });
      await click("确认交接");
      expect(dialog().getByRole("alert").textContent).toMatch(/占用|写锁/);
      expect(dialog().getByDisplayValue("approved")).toBeTruthy();
      await change("交接简报", "revised");
      await click("确认交接");
      await click("终端（TUI）");
      await click("确认交接");
      await click("取消");
      await open();
      await change("交接简报", "approved");
      await click("确认交接");
      const sent = calls.filter(c => c.method === "workspace.handoff").map(c => c.params as { handoff_id: string; confirmed_brief: string });
      expect(sent.map(p => p.confirmed_brief)).toEqual(["approved", "approved", "revised", "revised", "approved"]);
      expect(sent[0]?.handoff_id).toBeTruthy();
      expect(sent[0]?.handoff_id).toBe(sent[1]?.handoff_id);
      expect(new Set(sent.map(p => p.handoff_id)).size).toBe(4);
      expect(calls.some(c => c.method === "pty.kill" || JSON.stringify(c.params).includes("private tail"))).toBe(false);
    });

    it("asks to verify a changed handoff target instead of reporting a write lock", async () => {
      await mountApp({ ...setup, replies: { ...setup.replies,
        "workspace.handoff": Object.assign(new Error("Handoff target changed"), { code: 409 }),
      } });
      menu("打开会话 shell");
      await choose("交接…");
      await change("交接简报", "keep");
      await click("确认交接");
      expect(dialog().getByRole("alert").textContent).toMatch(/目标.*核实/);
      expect(dialog().getByDisplayValue("keep")).toBeTruthy();
    });

    it.each(["manual-id", "local-fast "])("keys retries by the confirmed value after cancelling a custom model %j", async custom => {
      const { calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "workspace.handoff": new Error("timeout"),
      } });
      menu("打开会话 shell");
      await choose("交接…");
      await change("交接简报", "keep");
      await change("模型", "local-fast");
      await click("自定义模型 ID");
      await change("模型", custom);
      await click("确认交接");
      await click("取消自定义模型 ID");
      await click("确认交接");
      await click("确认交接");
      const attempts = calls.filter(c => c.method === "workspace.handoff")
        .map(c => c.params as { model: string; handoff_id: string });
      expect(attempts.map(p => p.model)).toEqual([custom.trim(), "local-fast", "local-fast"]);
      expect(attempts[1]?.handoff_id === attempts[0]?.handoff_id).toBe(custom === "local-fast ");
      expect(attempts[2]).toEqual(attempts[1]);
    });

    it("explains a truncated empty export without overwriting the manual draft", async () => {
      await mountApp({ ...setup, replies: { ...setup.replies, "pty.export_excerpt": {
        origin_node_id: "local", pty_id: "p", excerpt: "", truncated: true, touched_files: [],
      } } });
      menu("打开会话 shell");
      await choose("交接…");
      await change("交接简报", "keep me");
      await click(excerpt);
      expect(dialog().getByText(/已截断.*手动填写/)).toBeTruthy();
      expect(dialog().getByDisplayValue("keep me")).toBeTruthy();
      expect(submit().disabled).toBe(false);
    });

    it.each([403, 408])("falls back to a manual brief after excerpt error %s", async code => {
      const { calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.export_excerpt": Object.assign(new Error("unavailable"), { code }),
        "workspace.handoff": Object.assign(new Error("No access"), { code: 403 }),
      } });
      menu("打开会话 shell");
      await choose("交接…");
      await click(excerpt);
      expect(dialog().getByText(code === 403 ? /重新连接.*手动/ : /手动填写/)).toBeTruthy();
      await change("交接简报", "manual");
      await click("确认交接");
      expect(calls.at(-1)?.params).toMatchObject({ confirmed_brief: "manual" });
      expect(dialog().getByRole("alert").textContent).toMatch(/权限/);
      expect(dialog().getByDisplayValue("manual")).toBeTruthy();
    });

    it("restores only object keys, disables offline links and refuses a same-ID PTY from the wrong device", async () => {
      const { storage, replies } = await mountApp(setup);
      replies["workspace.handoff"] = { source: { kind: "chat", thread_id: "chat" }, from_node_id: "local",
        to_node_id: "remote", target_kind: "tui", to_pty_id: "p", to_adapter: { slot: "codex" },
        brief_path: "handoff-briefs/brief-test.md", handoff_context: { source_label: "private" } };
      await click("打开会话 Codex · chat");
      await click("交接");
      await change("目标设备", "remote");
      await click("终端（TUI）");
      await click("确认交接");
      expect(dialog().getByRole("alert").textContent).toMatch(/终端/);
      expect(storage.get(WORKSPACE_TABS_STORAGE_KEY)).not.toContain("pty/p");
      expect([...storage.values()].join()).not.toContain("private");
      cleanup();
      const next = await mountApp({ ...setup, initialStorage: Object.fromEntries(storage), replies: {
        ...setup.replies, "hosts.list": { servers: [{ node_id: "remote", alias: "Lab", online: false }], ssh_targets: [] },
      } });
      const banner = screen.getByRole<HTMLButtonElement>("button", { name: /已交接至 Lab.*离线/ });
      expect(banner.disabled).toBe(true);
      fireEvent.click(banner);
      expect(next.calls.some(c => c.method === "pty.attach")).toBe(false);
    });

    it("retains the confirmed model, effort and id through an actual socket disconnect", async () => {
      const { socket, calls, replies } = await mountApp({ ...setup, replies: { ...setup.replies,
        "workspace.handoff": new Promise(() => {}),
      } });
      menu("打开会话 shell");
      await choose("交接…");
      await change("目标设备", "remote");
      await change("交接简报", "edited");
      await change("模型", "remote-fast");
      await change("推理档位", "high");
      await click("确认交接");
      vi.useFakeTimers();
      try {
        await act(async () => socket.onclose!());
        expect(submit().disabled).toBe(true);
        await act(async () => vi.advanceTimersByTimeAsync(500));
        await act(async () => socket.onopen!());
      } finally {
        vi.useRealTimers();
      }
      replies["workspace.handoff"] = Object.assign(new Error("Stop the active turn before opening a TUI"), { code: 409 });
      await click("确认交接");
      const sent = calls.filter(c => c.method === "workspace.handoff");
      expect(sent[0]?.params).toMatchObject({ model: "remote-fast", effort: "high", confirmed_brief: "edited" });
      expect(sent[1]?.params).toEqual(sent[0]?.params);
      expect(dialog().getByRole("alert").textContent).toContain("活跃任务");
    });

    it("does not silently retarget an unacknowledged request when defaults change on reconnect", async () => {
      const { socket, replies, calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "workspace.handoff": new Promise(() => {}),
      } });
      menu("打开会话 shell");
      await choose("交接…");
      await change("交接简报", "one only");
      await click("确认交接");
      replies["node.settings_get"] = makeSettings({ agent_configs: [
        { ...baseSlot, adapter: { slot: "claude" }, label: "Claude" },
      ] });
      replies["mount.list"] = [{ ...mount, mount_id: "replacement", local_path: "/replacement" }];
      vi.useFakeTimers();
      try {
        await act(async () => socket.onclose!());
        await act(async () => vi.advanceTimersByTimeAsync(500));
        await act(async () => socket.onopen!());
      } finally {
        vi.useRealTimers();
      }
      expect(submit().disabled).toBe(true);
      expect(dialog().getByLabelText<HTMLSelectElement>("目标挂载目录").value).toBe("");
      expect(dialog().getByLabelText<HTMLSelectElement>("目标引擎").value).toBe("");
      await change("目标挂载目录", "replacement");
      expect(submit().disabled).toBe(true);
      await change("目标引擎", "claude");
      expect(submit().disabled).toBe(false);
      replies["workspace.handoff"] = new Error("timeout");
      await click("确认交接");
      const sent = calls.filter(c => c.method === "workspace.handoff").map(c => c.params as { handoff_id: string });
      expect(sent[0]).toMatchObject({ target_mount_id: "here", target_adapter: { slot: "codex" } });
      expect(sent[1]).toMatchObject({ target_mount_id: "replacement", target_adapter: { slot: "claude" } });
      expect(sent[0]?.handoff_id).not.toBe(sent[1]?.handoff_id);
    });

    it("reopens the existing target without resubmitting and disables a revoked source after reload", async () => {
      const target = { ...chat, thread_id: "new", mount_id: "here", project_id: "repo" };
      const { calls, replies, storage } = await mountApp({ ...setup, replies: { ...setup.replies,
        "workspace.handoff": { source: { kind: "terminal", origin_node_id: "local", pty_id: "p" },
          from_node_id: "local", target_kind: "chat", to_node_id: "local", to_thread_id: "new", to_adapter: { slot: "codex" } },
      } });
      menu("打开会话 shell");
      await choose("交接…");
      await change("交接简报", "keep this");
      const anotherTab = { from: { kind: "chat", origin_node_id: "local", thread_id: "other" },
        to: { kind: "terminal", origin_node_id: "remote", pty_id: "other" } };
      storage.set("hitch.handoff.v1.local", JSON.stringify([anotherTab]));
      await click("确认交接");
      expect(JSON.parse(storage.get("hitch.handoff.v1.local")!)).toContainEqual(anotherTab);
      expect(dialog().getByDisplayValue("keep this")).toBeTruthy();
      replies["thread.list"] = [target, chat];
      await click("打开已创建的会话");
      expect(calls.filter(c => c.method === "workspace.handoff").map(c => c.params)).toEqual([
        expect.objectContaining({ confirmed_brief: "keep this" }),
      ]);
      expect(button("Codex · new").getAttribute("aria-pressed")).toBe("true");
      cleanup();
      const next = await mountApp({ ...setup, threads: [target, chat], initialStorage: Object.fromEntries(storage) });
      next.replies["pty.list"] = Object.assign(new Error("revoked"), { code: 403 });
      await click("交接自 MacBook-Pro · shell");
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /交接自.*无权访问/ }).disabled).toBe(true);
      expect(next.calls.some(c => c.method === "pty.attach")).toBe(false);
    });

    it("ignores a late list response after removing the newly created terminal", async () => {
      let finish!: (rows: PtySessionSummary[]) => void;
      const { calls, replies, push } = await mountApp({ ...setup, replies: { ...setup.replies,
        "workspace.handoff": { source: { kind: "chat", thread_id: "chat" }, from_node_id: "local",
          to_node_id: "local", target_kind: "tui", to_pty_id: "new", to_adapter: { slot: "codex" } },
      } });
      await click("打开会话 Codex · chat");
      await click("交接");
      await click("终端（TUI）");
      replies["pty.list"] = new Promise(resolve => { finish = resolve; });
      await click("确认交接");
      await act(async () => {
        push("event.pty_removed", { origin_node_id: "local", pty_id: "new" });
        finish([{ ...shell, pty_id: "new", title: "deleted" }]);
      });
      expect(dialog().getByRole("alert").textContent).toContain("已删除");
      await click("取消");
      expect(button("Codex · chat").getAttribute("aria-pressed")).toBe("true");
      expect(calls.some(c => c.method === "pty.attach")).toBe(false);
    });

    it("locks a remote TUI to its own project and accepts only its own export", async () => {
      const tui: PtySessionSummary = { ...shell, origin_node_id: "remote", mount_id: "there", project_id: "repo",
        title: "remote task", cwd: "/dest", session_kind: { kind: "agent_tui_worker", adapter: { slot: "codex" },
          model: null, effort: null, extra_args: [] } };
      const { calls } = await mountApp({ ...setup,
        mounts: [{ ...mount, project_id: "different", mount_id: "other" }, mount, remote],
        replies: { ...setup.replies,
          "pty.list": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote" ? [tui] : [],
          "pty.export_excerpt": { origin_node_id: "local", pty_id: "p", excerpt: "wrong device", truncated: false },
          "workspace.handoff": new Error("timeout"),
        } });
      menu("打开会话 remote task");
      await choose("交接…");
      expect(dialog().getByLabelText<HTMLSelectElement>("目标设备").value).toBe("remote");
      expect(dialog().getByLabelText<HTMLSelectElement>("目标挂载目录").value).toBe("there");
      await click(excerpt);
      expect(calls.at(-1)?.params).toEqual({ target_node_id: "remote", pty_id: "p" });
      expect(dialog().getByLabelText<HTMLTextAreaElement>("交接简报").value).toBe("");
      await change("交接简报", "safe");
      await change("目标设备", "local");
      expect(Array.from(dialog().getByLabelText<HTMLSelectElement>("目标挂载目录").options, o => o.value)).toEqual(["here"]);
      await click("确认交接");
      expect(calls.at(-1)?.params).toMatchObject({ source: { kind: "terminal", origin_node_id: "remote", pty_id: "p" },
        target_kind: "chat", target_mount_id: "here", target_adapter: { slot: "codex" }, confirmed_brief: "safe" });
    });

    it("accepts a local history receipt for a chat running on a remote executor", async () => {
      const old = { ...chat, thread_id: "old", origin_node_id: "remote" };
      const { replies } = await mountApp({ ...setup, threads: [old], replies: { ...setup.replies,
        "workspace.handoff": { source: { kind: "chat", thread_id: "old" }, from_node_id: "local",
          to_node_id: "local", target_kind: "chat", to_thread_id: "new", to_adapter: { slot: "codex" } },
      } });
      menu("打开会话 Codex · old");
      await choose("交接…");
      await change("目标设备", "local");
      replies["thread.list"] = [old, { ...chat, thread_id: "new", project_id: "repo", mount_id: "here" }];
      await click("确认交接");
      expect(button("Codex · new").getAttribute("aria-pressed")).toBe("true");
      await click("交接自 Lab · Codex · old");
      expect(button("Codex · old").getAttribute("aria-pressed")).toBe("true");
    });

    it("requires the user to stop a source turn even if it starts after the dialog opens", async () => {
      const { push, calls } = await mountApp(setup);
      await click("打开会话 Codex · chat");
      await click("交接");
      await change("交接简报", "stay here");
      const event = { thread_id: "chat", turn_id: "turn", seq: 1, item_id: null, event_kind: "turn_started",
        payload: {}, created_at_ms: 1 };
      await act(async () => push("event.thread_event", { event }));
      expect(submit().disabled).toBe(true);
      expect(dialog().getByText(/请先停止/)).toBeTruthy();
      await act(async () => push("event.thread_event", { event: { ...event, seq: 2, event_kind: "turn_completed" } }));
      expect(submit().disabled).toBe(false);
      expect(dialog().getByDisplayValue("stay here")).toBeTruthy();
      expect(calls.some(c => ["thread.cancel", "workspace.handoff"].includes(c.method))).toBe(false);
    });

    it("rechecks an unopened source before Chat handoff could cancel another client's turn", async () => {
      const { replies, calls } = await mountApp(setup);
      menu("打开会话 Codex · chat");
      await choose("交接…");
      replies["thread.list"] = [{ ...chat, status: "awaiting_permission" }];
      await click("确认交接");
      expect(dialog().getByRole("alert").textContent).toMatch(/请先停止/);
      expect(calls.some(c => ["thread.cancel", "workspace.handoff"].includes(c.method))).toBe(false);
    });

    const sameIdList = ({ target_node_id }: { target_node_id: string }) => [{
      ...shell, origin_node_id: target_node_id, project_id: "repo", title: target_node_id + " shell",
      mount_id: target_node_id === "local" ? "here" : "there",
    }];

    it("tombstones remote/p before either late list can restore it over local/p", async () => {
      let release!: (rows: PtySessionSummary[]) => void;
      const pending = new Promise<PtySessionSummary[]>(resolve => { release = resolve; });
      const { calls, push } = await mountApp({ ...setup, initialStorage: {
        "hitch.handoff.v1.local": JSON.stringify([{ from: { kind: "chat", thread_id: "chat", origin_node_id: "local" },
          to: { kind: "terminal", origin_node_id: "remote", pty_id: "p" } }]),
      }, replies: { ...setup.replies,
        "pty.list": ({ target_node_id }: { target_node_id: string }) => target_node_id === "local" ? [shell] : pending,
      } });
      await click("打开会话 Codex · chat");
      const label = /已交接至 Lab/;
      await click("已交接至 Lab · 重新核实");
      expect(calls.filter(c => c.method === "pty.list" && (c.params as { target_node_id: string }).target_node_id === "remote"))
        .toHaveLength(2);
      menu("打开会话 shell");
      await act(async () => push("event.pty_removed", { origin_node_id: "remote", pty_id: "p" }));
      expect.soft(screen.getByRole<HTMLButtonElement>("button", { name: label }).disabled).toBe(true);
      expect.soft(screen.queryByRole("menuitem", { name: "交接…" }) !== null).toBe(true);
      await act(async () => release(sameIdList({ target_node_id: "remote" })));
      expect.soft(screen.queryByLabelText("打开会话 remote shell")).toBeNull();
      expect.soft(screen.queryByLabelText("切换到 remote shell")).toBeNull();
      expect(calls.filter(c => c.method === "pty.attach")).toEqual([]);
      expect(button("Codex · chat").getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /已交接至 Lab.*已删除/ }).disabled).toBe(true);
      await choose("交接…");
      expect(dialog().getByText("终端 · MacBook-Pro · shell")).toBeTruthy();
    });

    it("retains both denied peers across links and sessions until reconnect", async () => {
      const first = { kind: "chat", origin_node_id: "local", thread_id: "chat" };
      const local = { kind: "terminal", origin_node_id: "local", pty_id: "p" };
      const remote = { ...local, origin_node_id: "remote" };
      const { replies, socket, calls } = await mountApp({ ...setup, threads: [chat, { ...chat, thread_id: "other" }],
        initialStorage: { "hitch.handoff.v1.local": JSON.stringify([
          { from: first, to: local }, { from: first, to: remote }, { from: local, to: { ...first, thread_id: "other" } },
        ]) }, replies: { ...setup.replies, "pty.list": sameIdList },
      });
      await click("打开会话 Codex · chat");
      replies["pty.list"] = Object.assign(new Error("revoked"), { code: 403 });
      await click("已交接至 MacBook-Pro · local shell");
      expect(screen.getByRole<HTMLButtonElement>("button", { name: /local shell.*无权访问/ }).disabled).toBe(true);
      replies["pty.list"] = Object.assign(new Error("gone"), { code: 404 });
      await click("已交接至 Lab · remote shell");
      const disabled = () => screen.getAllByRole<HTMLButtonElement>("button", { name: /交接(自|至).*shell/ }).map(b => b.disabled);
      expect.soft(disabled()).toEqual([true, true]);
      await click("打开会话 Codex · other");
      expect.soft(disabled()).toEqual([true]);
      expect(calls.filter(c => c.method === "pty.attach")).toEqual([]);
      replies["pty.list"] = sameIdList;
      vi.useFakeTimers();
      try {
        await act(async () => socket.onclose!());
        await act(async () => vi.advanceTimersByTimeAsync(500));
        await act(async () => socket.onopen!());
      } finally {
        vi.useRealTimers();
      }
      await click("切换到 Codex · chat");
      expect(disabled()).toEqual([false, false]);
    });

    it.each(["remote", "local"])("keeps review drafts bound to the owner after removing %s/p", async removed => {
      const { push } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.list": (params: { target_node_id: string }) => sameIdList(params).map(t => ({ ...t,
          session_kind: { kind: "agent_tui_worker", adapter: { slot: "codex" }, model: null, effort: null, extra_args: [] },
        })),
        "workspace.diff": [{ old_path: "a.ts", new_path: "a.ts", binary: false, hunks: [{
          header: "@@ -0,0 +1 @@", old_start: 0, old_lines: 0, new_start: 1, new_lines: 1,
          lines: [{ kind: "addition", old_line: null, new_line: 1, content: "added" }],
        }] }],
      } });
      await click("打开会话 local shell");
      await click("查看 Diff");
      fireEvent.change(screen.getByLabelText("总评"), { target: { value: "local review" } });
      await act(async () => push("event.pty_removed", { origin_node_id: removed, pty_id: "p" }));
      if (removed === "local") {
        await click("打开会话 remote shell");
        if (!screen.queryByLabelText("总评")) await click("查看 Diff");
      }
      expect(screen.getByLabelText<HTMLTextAreaElement>("总评").value).toBe(removed === "local" ? "" : "local review");
    });

    it("sends inline cleanup only to the selected exited terminal owner", async () => {
      const { calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.list": (params: { target_node_id: string }) => sameIdList(params).map(t => ({ ...t, running: false, exit_code: 0 })),
        "pty.remove": { removed: true, pty_id: "p" },
      } });
      await click("彻底清除 remote shell");
      expect(calls.filter(c => c.method === "pty.remove")).toEqual([
        { method: "pty.remove", params: { target_node_id: "remote", pty_id: "p" } },
      ]);
      expect(screen.queryByLabelText("打开会话 remote shell")).toBeNull();
      expect(button("打开会话 local shell").textContent).toContain("已退出");
    });

    it("restores a mounted legacy tab from its own device while a peer list is pending", async () => {
      let release!: (rows: PtySessionSummary[]) => void;
      const pending = new Promise<PtySessionSummary[]>(resolve => { release = resolve; });
      const { storage, calls } = await mountApp({ ...setup, initialStorage: {
        [ACTIVE_WORKSPACE_STORAGE_KEY]: "here",
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({ here: {
          tabs: [{ kind: "terminal", id: "pty/p", ptyId: "p", title: "mounted" }], activeTabId: "pty/p",
        } }),
      }, replies: { ...setup.replies, "pty.list": (params: { target_node_id: string }) =>
        params.target_node_id === "remote" ? pending : sameIdList(params) } });
      expect(JSON.parse(storage.get(WORKSPACE_TABS_STORAGE_KEY)!).here?.tabs[0]?.nodeId).toBe("local");
      await act(async () => release(sameIdList({ target_node_id: "remote" })));
      expect(button("mounted").getAttribute("aria-pressed")).toBe("true");
      await waitFor(() => expect(calls.filter(c => c.method === "pty.attach").map(c => c.params)).toEqual([
        { target_node_id: "local", pty_id: "p", last_byte_offset: 0 },
      ]));
    });

    it.each([false, true])("preserves an unowned Home tab across duplicate mounted IDs (remote delayed %s)", async delayed => {
      let release!: (rows: PtySessionSummary[]) => void;
      const pending = new Promise<PtySessionSummary[]>(resolve => { release = resolve; });
      const { storage, calls } = await mountApp({ ...setup, initialStorage: {
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({ [HOME_WORKSPACE_ID]: {
          tabs: [{ kind: "terminal", id: "pty/p", ptyId: "p", title: "legacy" }], activeTabId: "pty/p",
        } }),
      }, replies: { ...setup.replies, "hosts.list": { servers: [hosts.servers[0]], ssh_targets: [] },
        "pty.list": (params: { target_node_id: string }) =>
          delayed && params.target_node_id === "remote" ? pending : sameIdList(params),
      } });
      if (delayed) await act(async () => release(sameIdList({ target_node_id: "remote" })));
      expect(button("legacy").getAttribute("aria-pressed")).toBe("true");
      expect(JSON.parse(storage.get(WORKSPACE_TABS_STORAGE_KEY)!)[HOME_WORKSPACE_ID].tabs[0].nodeId).toBeUndefined();
      expect(calls.some(c => c.method === "pty.attach" || c.method === "pty.kill")).toBe(false);
    });

    it.each(["关闭", "关闭其他"])("targets only the remote same-ID shell for tab action %s", async action => {
      const { calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.list": sameIdList, "pty.kill": { pty_id: "p", exit_code: 0 },
      } });
      await click("打开会话 remote shell");
      if (action === "关闭其他") {
        await click("新建标签页");
        await choose("新建 Agent 对话");
        menu("新对话");
        await choose("关闭其他标签");
      } else {
        menu("remote shell");
        await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: /^关闭(Ctrl|⌘)/ })); });
      }
      expect(calls.filter(c => c.method === "pty.kill").map(c => c.params)).toEqual([
        { target_node_id: "remote", pty_id: "p" },
      ]);
      expect(menu("打开会话 local shell")).toContain("停止终端");
    });

    it("does not infer the owner of an ambiguous legacy home tab", async () => {
      const { calls } = await mountApp({ ...setup, initialStorage: {
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({ [HOME_WORKSPACE_ID]: {
          tabs: [{ kind: "terminal", id: "pty/p", ptyId: "p", title: "legacy" }], activeTabId: "pty/p",
        } }),
      }, replies: { ...setup.replies,
        "pty.list": ({ target_node_id }: { target_node_id: string }) => [{ ...shell, origin_node_id: target_node_id }],
      } });
      expect(top()?.disabled ?? true).toBe(true);
      await click("关闭 legacy");
      expect(calls.some(c => c.method === "pty.kill" || c.method === "pty.attach")).toBe(false);
    });

    it("opens the exact linked shell even when another device lists its ID", async () => {
      const { calls } = await mountApp({ ...setup, initialStorage: {
        "hitch.handoff.v1.local": JSON.stringify([{ from: { kind: "chat", thread_id: "chat", origin_node_id: "local" },
          to: { kind: "terminal", origin_node_id: "remote", pty_id: "p" } }]),
      }, replies: { ...setup.replies, "pty.list": sameIdList } });
      await click("打开会话 Codex · chat");
      await click("已交接至 Lab · remote shell");
      expect(button("remote shell").getAttribute("aria-pressed")).toBe("true");
      await waitFor(() => expect(calls.filter(c => c.method === "pty.attach").map(c => c.params)).toEqual([
        { target_node_id: "remote", pty_id: "p", last_byte_offset: 0 },
      ]));
    });

    it("clears the second same-ID shell without detaching the active one", async () => {
      const { calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.list": sameIdList, "pty.remove": { pty_id: "p", removed: true },
      } });
      await click("打开会话 local shell");
      menu("打开会话 remote shell");
      await choose("彻底清除");
      await click("停止并清除");
      expect(calls).toContainEqual({ method: "pty.remove", params: { target_node_id: "remote", pty_id: "p", force: true } });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(screen.queryByLabelText("打开会话 remote shell")).toBeNull();
      expect(button("local shell").getAttribute("aria-pressed")).toBe("true");
      await click("交接");
      expect(dialog().getByText("终端 · MacBook-Pro · local shell")).toBeTruthy();
    });

    it.each(["local", "remote"])("discards only the removed same-ID shell draft when editing %s", async node => {
      const { push } = await mountApp({ ...setup, replies: { ...setup.replies, "pty.list": sameIdList } });
      menu("打开会话 " + node + " shell");
      await choose("交接…");
      await change("交接简报", "confirmed");
      await act(async () => push("event.pty_removed", { origin_node_id: "remote", pty_id: "p" }));
      expect(screen.queryByLabelText("打开会话 remote shell")).toBeNull();
      if (node === "local") expect(dialog().getByDisplayValue("confirmed")).toBeTruthy();
      else expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("binds sidebar exports to the selected node even when two mounts share a PTY ID", async () => {
      const { calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.list": sameIdList,
        "pty.export_excerpt": ({ target_node_id }: { target_node_id: string }) => ({
          origin_node_id: target_node_id, pty_id: "p", excerpt: target_node_id + " tail", truncated: false,
        }),
      } });
      for (const node of ["local", "remote"]) {
        menu("打开会话 " + node + " shell");
        await choose("交接…");
        await click(excerpt);
        expect(calls.at(-1)).toEqual({ method: "pty.export_excerpt", params: { target_node_id: node, pty_id: "p" } });
        expect(dialog().getByDisplayValue(node + " tail")).toBeTruthy();
        await click("取消");
      }
    });

    it("retains the selected device when an available terminal becomes the active tab", async () => {
      const { calls } = await mountApp({ ...setup, replies: { ...setup.replies,
        "pty.list": sameIdList,
        "pty.export_excerpt": { origin_node_id: "remote", pty_id: "p", excerpt: "valid", truncated: false },
      } });
      await click("打开会话 remote shell");
      await click("交接");
      await click(excerpt);
      expect(calls.filter(c => c.method === "pty.export_excerpt").map(c => c.params)).toEqual([
        { target_node_id: "remote", pty_id: "p" },
      ]);
    });

    it.each(["local", "remote"])("keeps the restored %s terminal tab bound across a same-ID listing", async node => {
      const ws = node === "local" ? "here" : "there";
      const { calls } = await mountApp({ ...setup, initialStorage: {
        [ACTIVE_WORKSPACE_STORAGE_KEY]: ws,
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({ [ws]: {
          tabs: [{ kind: "terminal", id: "pty/p", ptyId: "p", nodeId: node, title: node + " shell" }],
          activeTabId: "pty/p",
        } }),
      }, replies: { ...setup.replies,
        "pty.list": sameIdList,
        "pty.export_excerpt": { origin_node_id: node, pty_id: "p", excerpt: "valid", truncated: false },
      } });
      await click("交接");
      await click(excerpt);
      expect(calls.filter(c => c.method === "pty.export_excerpt")).toEqual([
        { method: "pty.export_excerpt", params: { target_node_id: node, pty_id: "p" } },
      ]);
      await waitFor(() => expect(calls.filter(c => c.method === "pty.attach").map(c => c.params)).toEqual([
        { target_node_id: node, pty_id: "p", last_byte_offset: 0 },
      ]));
    });

    it("rechecks an online peer absent at cold start before restoring its banner", async () => {
      const remoteChat = { ...chat, thread_id: "chat_local_remote_t", origin_node_id: "remote", mount_id: "there" };
      const { replies, calls } = await mountApp({ ...setup, initialStorage: {
        "hitch.handoff.v1.local": JSON.stringify([{ from: { kind: "chat", thread_id: remoteChat.thread_id, origin_node_id: "remote" },
          to: { kind: "terminal", origin_node_id: "local", pty_id: "p" } }]),
      } });
      await click("打开会话 shell");
      const back = "交接自 Lab · 重新核实";
      await click(back);
      expect(calls.some(c => c.method === "thread.subscribe")).toBe(false);
      replies["thread.list"] = [remoteChat];
      await click(back);
      expect(button("Codex · chat_loc").getAttribute("aria-pressed")).toBe("true");
      await click("已交接至 MacBook-Pro · shell");
      expect(button("交接自 Lab · Codex · chat_loc")).toBeTruthy();
    });

    it("allows reverification after a remote thread is omitted by a temporary list timeout", async () => {
      const remoteChat = { ...chat, thread_id: "chat_local_remote_t", origin_node_id: "remote", mount_id: "there" };
      const { replies, calls } = await mountApp({ ...setup, threads: [remoteChat], initialStorage: {
        "hitch.handoff.v1.local": JSON.stringify([{ from: { kind: "chat", thread_id: remoteChat.thread_id, origin_node_id: "remote" },
          to: { kind: "terminal", origin_node_id: "local", pty_id: "p" } }]),
      } });
      await click("打开会话 shell");
      const back = "交接自 Lab · Codex · chat_loc";
      replies["thread.list"] = [];
      await click(back);
      expect(calls.some(c => c.method === "thread.subscribe")).toBe(false);
      expect((button(back) as HTMLButtonElement).disabled).toBe(false);
      replies["thread.list"] = [remoteChat];
      await click(back);
      expect(button("Codex · chat_loc").getAttribute("aria-pressed")).toBe("true");
    });

    it("blocks absent and read-only mounts, and retries a mismatched target snapshot", async () => {
      const { replies } = await mountApp({ ...setup, mounts: [{ ...remote, role: "readonly-spec" }],
        replies: { ...setup.replies, "node.settings_get": makeSettings() } });
      menu("打开会话 Codex · chat");
      await choose("交接…");
      expect(dialog().getByText(/无可用挂载/)).toBeTruthy();
      expect(submit().disabled).toBe(true);
      await change("目标设备", "remote");
      replies["node.settings_get"] = remoteNode;
      await click("重试加载引擎");
      expect(dialog().getByLabelText("目标引擎").textContent).toContain("Lab Codex");
      expect(dialog().getByLabelText("目标挂载目录").textContent).toContain("只读");
      expect(submit().disabled).toBe(true);
    });
  });

  it("opens an available chat, pins it, closes only its tab, then confirms idle deletion", async () => {
    const { calls, storage } = await mountApp({ threads: [chat], replies: {
      "thread.delete": { thread_id: "chat", deleted: true },
    } });
    const available = "打开会话 Codex · chat";
    const open = "切换到 Codex · chat";
    expect(menu(available)).toEqual(["打开", "查看变更", "交接…", "置顶", "标记为未读", "复制会话 ID", "永久删除…"]);
    await choose("打开");
    expect(menu(open)).toEqual(["查看变更", "交接…", "置顶", "标记为未读", "复制会话 ID", "关闭标签", "永久删除…"]);
    await choose("置顶");
    expect(menu(open)).toContain("取消置顶");
    await choose("关闭标签");
    expect(calls.some(c => c.method === "thread.delete")).toBe(false);
    menu(available);
    await choose("永久删除…");
    const dialog = screen.getByRole("dialog", { name: "永久删除会话" });
    expect(dialog.textContent).toContain("仅删除 Hitch 会话记录，不会删除工作区目录、代码文件或 Git 历史");
    expect(dialog.textContent).toContain("MacBook-Pro");
    expect(dialog.textContent).toContain("Codex · chat");
    expect(dialog.textContent).toContain("无排队消息");
    await click("永久删除");
    expect(calls).toContainEqual({ method: "thread.delete", params: { thread_id: "chat", target_node_id: "local" } });
    expect(screen.queryByText("Codex · chat")).toBeNull();
    expect(JSON.parse(storage.get("hitch.sidebar.prefs")!).pinnedThreadIds).toEqual([]);
  });

  it("discards a draft without touching the server", async () => {
    const { calls } = await mountApp();
    await click("新建 Agent 对话");
    expect(menu("切换到 新对话")).toEqual(["打开", "关闭并丢弃草稿"]);
    expect(within(screen.getByRole("menu")).getByRole("separator").nextElementSibling?.textContent).toBe("关闭并丢弃草稿");
    await choose("关闭并丢弃草稿");
    expect(screen.queryByLabelText("切换到 新对话")).toBeNull();
    expect(calls.some(c => c.method === "thread.delete")).toBe(false);
  });

  const mounted = { ...chat, thread_id: "chat_local_remote_id", origin_node_id: "remote" };
  const handedOff = { ...chat, thread_id: "50f74c06-9a15-45eb-851f-d81a2ffca9c4", origin_node_id: "remote" };
  const offlinePeer = { servers: [{ node_id: "remote", alias: "Workstation", online: false }], ssh_targets: [] };

  it("requires a second, explicit force confirmation on 409 and routes to the owning device", async () => {
    const { calls } = await mountApp({ threads: [mounted], replies: {
      "hosts.list": { servers: [{ node_id: "remote", alias: "Workstation", online: true }], ssh_targets: [] },
      "thread.delete": ({ force }: { force?: boolean }) => force ? { thread_id: "chat_local_remote_id", deleted: true }
        : Object.assign(new Error("会话仍在运行"), { code: 409 }),
    } });
    menu("打开会话 Codex · chat_loc");
    await choose("永久删除…");
    await click("永久删除");
    expect(screen.getByRole("dialog").textContent).toContain("Workstation");
    expect(calls.filter(c => c.method === "thread.delete").map(c => c.params))
      .toEqual([{ thread_id: "chat_local_remote_id", target_node_id: "remote" }]);
    await click("停止并删除");
    expect(calls).toContainEqual({ method: "thread.delete", params: { thread_id: "chat_local_remote_id", target_node_id: "remote", force: true } });
    expect(screen.queryByText("Codex · chat_loc")).toBeNull();
  });

  it("keeps the remote record when its owner is offline", async () => {
    const { calls } = await mountApp({ threads: [mounted], replies: {
      "hosts.list": { servers: [{ node_id: "remote", alias: "Workstation", online: false }], ssh_targets: [] },
    } });
    menu("打开会话 Codex · chat_loc");
    await choose("永久删除…");
    expect(screen.getByRole("dialog").textContent).toContain("离线");
    expect((button("永久删除") as HTMLButtonElement).disabled).toBe(true);
    await click("取消");
    expect(button("打开会话 Codex · chat_loc").title).toBe("Codex · chat_loc");
    expect(calls.some(c => c.method === "thread.delete")).toBe(false);
  });

  it("deletes local handoff history even when the execution peer is offline", async () => {
    const { calls } = await mountApp({ threads: [handedOff], replies: {
      "hosts.list": offlinePeer, "thread.delete": { thread_id: handedOff.thread_id, deleted: true },
    } });
    menu("打开会话 Codex · 50f74c06");
    await choose("永久删除…");
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("MacBook-Pro");
    expect(dialog.textContent).toContain("无排队消息");
    expect(dialog.textContent).not.toContain("离线");
    await click("永久删除");
    expect(calls).toContainEqual({ method: "thread.delete", params: { thread_id: handedOff.thread_id, target_node_id: "local" } });
    expect(screen.queryByText("Codex · 50f74c06")).toBeNull();
  });

  it("clears a handoff tab and its preferences only on the storage host broadcast", async () => {
    const { thread_id } = handedOff;
    const { push, storage } = await mountApp({ threads: [handedOff], initialStorage: {
      [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({ [HOME_WORKSPACE_ID]: {
        tabs: [{ kind: "chat", id: thread_id, threadId: thread_id, nodeId: "remote" }], activeTabId: thread_id,
      } }),
      "hitch.sidebar.prefs": JSON.stringify({ pinnedThreadIds: [thread_id] }),
    }, replies: { "hosts.list": offlinePeer } });
    const tab = button("切换到 Codex · 50f74c06");
    await act(async () => push("event.thread_deleted", { origin_node_id: "remote", thread_id }));
    expect(tab.isConnected).toBe(true);
    expect(tab.getAttribute("aria-pressed")).toBe("true");
    await act(async () => push("event.thread_deleted", { origin_node_id: "local", thread_id }));
    expect(screen.queryByText("Codex · 50f74c06")).toBeNull();
    expect(storage.get(WORKSPACE_TABS_STORAGE_KEY)).not.toContain(thread_id);
    expect(JSON.parse(storage.get("hitch.sidebar.prefs")!).pinnedThreadIds).toEqual([]);
  });

  it("validates handoff deletions received before reconnect health against the new local identity", async () => {
    const { thread_id } = handedOff;
    const { socket, push, calls, storage } = await mountApp({ threads: [handedOff, mounted], initialStorage: {
      [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({ [HOME_WORKSPACE_ID]: {
        tabs: [{ kind: "chat", id: thread_id, threadId: thread_id, nodeId: "remote" }], activeTabId: thread_id,
      } }),
      "hitch.sidebar.prefs": JSON.stringify({ pinnedThreadIds: [thread_id, mounted.thread_id] }),
    }, replies: { "hosts.list": offlinePeer } });
    let health!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>(resolve => { health = resolve; }));
    vi.useFakeTimers();
    try {
      await act(async () => socket.onclose!());
      await act(async () => vi.advanceTimersByTimeAsync(500));
      await act(async () => socket.onopen!());
      await act(async () => {
        push("event.thread_deleted", { thread_id, origin_node_id: "local" });
        push("event.thread_deleted", { thread_id: mounted.thread_id, origin_node_id: "local" });
      });
      expect(calls.filter(c => c.method === "thread.list")).toHaveLength(1);
      await act(async () => health(Response.json({ node_id: "local", display_name: "MacBook-Pro" })));
      expect(calls.filter(c => c.method === "thread.list")).toHaveLength(2);
      expect(screen.queryAllByText("Codex · 50f74c06")).toHaveLength(0);
      expect(storage.get(WORKSPACE_TABS_STORAGE_KEY)).not.toContain(thread_id);
      expect(JSON.parse(storage.get("hitch.sidebar.prefs")!).pinnedThreadIds).toEqual([mounted.thread_id]);
      expect(button("打开会话 Codex · chat_loc").title).toBe("Codex · chat_loc");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps stale handoff lists out and ignores wrong-host broadcasts before the first list", async () => {
    let finish!: (rows: ThreadSummary[]) => void;
    const { push } = await mountApp({ replies: {
      "thread.list": new Promise(resolve => { finish = resolve; }),
    } });
    await act(async () => {
      push("event.thread_deleted", { origin_node_id: "local", thread_id: handedOff.thread_id });
      push("event.thread_deleted", { origin_node_id: "local", thread_id: mounted.thread_id });
      finish([handedOff, mounted]);
    });
    expect(screen.queryByLabelText("打开会话 Codex · 50f74c06")).toBeNull();
    expect(button("打开会话 Codex · chat_loc").title).toBe("Codex · chat_loc");
    await act(async () => push("event.thread_deleted", { origin_node_id: "remote", thread_id: mounted.thread_id }));
    expect(screen.queryByLabelText("打开会话 Codex · chat_loc")).toBeNull();
  });

  it.each([
    ["50f74c06", handedOff, "local"],
    ["chat_loc", mounted, "remote"],
  ] as const)("routes sidebar cancellation of %s to its storage host", async (label, thread, target_node_id) => {
    const { thread_id } = thread;
    const start = { thread_id, turn_id: "run", seq: 1, event_kind: "turn_started", payload: {}, created_at_ms: 1 };
    const { calls, push } = await mountApp({ threads: [{ ...thread, status: "running" }], replies: {
      "hosts.list": { servers: [{ node_id: "remote", alias: "Workstation", online: true }], ssh_targets: [] },
      "thread.subscribe": [start],
    } });
    menu("打开会话 Codex · " + label);
    await choose("停止运行");
    await act(async () => push("event.thread_event", { event: { ...start, seq: 2, event_kind: "turn_cancelled" } }));
    expect(calls).toContainEqual({ method: "thread.cancel", params: { thread_id, turn_id: "run", target_node_id } });
  });

  it("keeps a restored offline terminal unconfirmed until its owner reports exit", async () => {
    await mountApp({ initialStorage: {
      [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({ [HOME_WORKSPACE_ID]: {
        tabs: [{ kind: "terminal", id: "pty/p", ptyId: "p", title: "remote shell", nodeId: "remote" }],
        activeTabId: "pty/p",
      } }),
    }, replies: { "hosts.list": { servers: [{ node_id: "remote", alias: "Workstation", online: false }], ssh_targets: [] } } });
    expect(button("切换到 remote shell").textContent).not.toContain("已退出");
    expect(menu("切换到 remote shell")).toEqual(["更改终端标题…", "交接…", "复制终端 ID", "关闭标签"]);
  });

  it.each(["thread.subscribe", "thread.set_model"])("preserves unsent draft and settings when deleted during %s", async pending => {
    let finish!: (result: ThreadSummary | never[]) => void;
    const { calls, push, replies } = await mountApp({ replies: {
      "thread.create": { ...chat, last_seq: 0, workspace_path: "/repo", permission_mode: "full_access" },
      [pending]: new Promise(resolve => { finish = resolve; }),
    } });
    await click("新建 Agent 对话");
    await click("选择工作目录");
    fireEvent.change(screen.getByLabelText("工作目录路径"), { target: { value: "/repo" } });
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /完全访问/ }));
    if (pending === "thread.set_model") {
      fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
      await click("推理强度：高");
      await click("手动输入模型 ID…");
      fireEvent.change(screen.getByLabelText("自定义模型 ID"), { target: { value: "chosen" } });
      await click("应用");
    }
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "第一段" } });
    await click("发送");
    expect(calls.some(c => c.method === pending)).toBe(true);
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "第二段" } });
    await act(async () => {
      push("event.thread_deleted", { origin_node_id: "local", thread_id: "chat" });
      finish(pending === "thread.set_model" ? chat : []);
    });
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("第一段\n\n第二段");
    expect(calls.some(c => c.method === "thread.prompt")).toBe(false);
    expect(button("切换到 新对话").getAttribute("aria-pressed")).toBe("true");
    replies["thread.create"] = new Error("offline");
    await click("发送");
    expect(calls.filter(c => c.method === "thread.create").map(c => c.params)).toEqual(
      Array(2).fill(expect.objectContaining({ workspace_path: "/repo", permission_mode: "full_access" })),
    );
  });

  it("never infers a terminal exit from a mismatched kill acknowledgement", async () => {
    await mountApp({ terminals: [shell], replies: { "pty.kill": { pty_id: "other", exit_code: 0 } } });
    menu("打开会话 shell");
    await choose("停止终端");
    expect(button("打开会话 shell").textContent).not.toContain("已退出");
    expect(screen.getByRole("alert").textContent).toContain("未确认停止");
    expect(menu("打开会话 shell")).toContain("停止终端");
  });

  it("dismisses the top tab menu when another device removes its terminal", async () => {
    const { push } = await mountApp({ terminals: [shell], replies: { "pty.attach": { ...shell, snapshot_base64: "" } } });
    await click("打开会话 shell");
    fireEvent.contextMenu(button("shell").closest(".ws-tab")!);
    expect(screen.getByRole("menuitem", { name: "固定标签" })).toBeTruthy();
    await act(async () => push("event.pty_removed", { origin_node_id: "local", pty_id: "p" }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("holds a temporary subscription through paginated replay and cancellation", async () => {
    const first = { thread_id: "chat", turn_id: "old", seq: 1, event_kind: "turn_completed", payload: {}, created_at_ms: 1 };
    const { calls, push } = await mountApp({ threads: [{ ...chat, status: "running", last_seq: 2 }],
      replies: { "thread.subscribe": [first] } });
    menu("打开会话 Codex · chat");
    await choose("停止运行");
    expect(calls.some(c => c.method === "thread.cancel" || c.method === "thread.unsubscribe")).toBe(false);
    const started = { ...first, turn_id: "current", seq: 2, event_kind: "turn_started" };
    await act(async () => push("event.thread_event", { event: started }));
    expect(calls).toContainEqual({ method: "thread.cancel", params: { thread_id: "chat", turn_id: "current", target_node_id: "local" } });
    expect(calls.some(c => c.method === "thread.unsubscribe")).toBe(false);
    await act(async () => push("event.thread_event", { event: { ...started, seq: 3, event_kind: "turn_cancelled" } }));
    expect(calls).toContainEqual({ method: "thread.unsubscribe", params: { thread_id: "chat" } });
    expect(menu("打开会话 Codex · chat")).not.toContain("停止运行");
  });

  it("blocks confirmation until the queue snapshot settles and preserves a rejected deletion", async () => {
    let resolve!: (items: unknown) => void;
    const { replies } = await mountApp({ threads: [chat], replies: {
      "thread.queue_list": new Promise(done => { resolve = done; }),
      "thread.delete": new Error("无权删除"),
    } });
    menu("打开会话 Codex · chat");
    await choose("永久删除…");
    expect((button("永久删除") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => resolve({ thread_id: "chat", items: [] }));
    await click("永久删除");
    expect(screen.getByRole("dialog").textContent).toContain("无权删除");
    replies["thread.delete"] = { thread_id: "other", deleted: true };
    await click("永久删除");
    expect(screen.getByRole("dialog").textContent).toContain("未确认删除");
    await click("取消");
    expect(button("打开会话 Codex · chat").title).toBe("Codex · chat");
  });

  it("returns keyboard focus on Escape without acting on the session", async () => {
    await mountApp({ threads: [chat] });
    const row = button("打开会话 Codex · chat");
    row.focus();
    fireEvent.keyDown(row, { key: "F10", shiftKey: true });
    const root = screen.getByRole("menu");
    fireEvent.keyDown(root, { key: "ArrowDown" });
    expect(document.getElementById(root.getAttribute("aria-activedescendant")!)).toBe(screen.getByRole("menuitem", { name: "打开" }));
    fireEvent.keyDown(root, { key: "Escape" });
    expect(document.activeElement).toBe(row);
  });

  it("closes the menu on a left click of the same session and leaves the plus toggle intact", async () => {
    await mountApp({ threads: [chat] });
    const row = button("打开会话 Codex · chat");
    menu("打开会话 Codex · chat");
    fireEvent.pointerDown(row, { button: 0 });
    expect(screen.queryByRole("menu")).toBeNull();
    await act(async () => { fireEvent.click(row); });
    menu("切换到 Codex · chat");
    await click("切换到 Codex · chat");
    expect(screen.queryByRole("menu")).toBeNull();
    const plus = button("新建标签页");
    await click("新建标签页");
    fireEvent.pointerDown(plus, { button: 0 });
    expect(screen.getByRole("menu").getAttribute("aria-label")).toBe("新建标签页菜单");
    await click("新建标签页");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("does not show the global queue error behind a deletion prompt", async () => {
    await mountApp({ threads: [chat], replies: { "thread.queue_list": new Error("读取队列失败") } });
    menu("打开会话 Codex · chat");
    await choose("永久删除…");
    expect(screen.getByRole("dialog").textContent).toContain("排队状态未确认");
    expect(screen.queryByText(/读取队列失败/)).toBeNull();
  });

  it("does not turn a failed force request into a conflict when the run has finished", async () => {
    let fail!: (err: Error) => void;
    const start = { thread_id: "chat", turn_id: "run", seq: 1, event_kind: "turn_started", payload: {}, created_at_ms: 1 };
    const { push } = await mountApp({ threads: [{ ...chat, status: "running" }], replies: {
      "thread.subscribe": [start], "thread.delete": new Promise(resolve => { fail = resolve; }),
    } });
    await click("打开会话 Codex · chat");
    menu("切换到 Codex · chat");
    await choose("永久删除…");
    await click("停止并删除");
    await act(async () => {
      push("event.thread_event", { event: { ...start, seq: 2, event_kind: "turn_completed" } });
      fail(new Error("设备拒绝删除"));
    });
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("设备拒绝删除");
    expect(dialog.textContent).not.toContain("状态冲突");
    expect(within(dialog).getByRole("button", { name: "永久删除" }).hasAttribute("disabled")).toBe(false);
  });

  it("removes a background session without navigating away from device settings", async () => {
    const { push } = await mountApp({ threads: [chat] });
    await click("打开会话 Codex · chat");
    await click("设备设置");
    await act(async () => push("event.thread_deleted", { origin_node_id: "local", thread_id: "chat" }));
    expect(screen.getByRole("navigation", { name: "设置设备" })).toBeTruthy();
    await click("工作区");
    expect(screen.queryByText("Codex · chat")).toBeNull();
  });

  it("closes only the drawer view and removes its references on a later broadcast", async () => {
    let n = 0;
    const { calls, push } = await mountApp({ replies: {
      "pty.spawn": () => ({ ...shell, pty_id: "p" + ++n, title: "shell" + n }),
      "pty.attach": { ...shell, snapshot_base64: "" },
    } });
    await click("新建 Agent 对话");
    await click("打开终端");
    await click("关闭抽屉视图，保留终端");
    expect(screen.queryByLabelText("终端抽屉")).toBeNull();
    expect(button("打开会话 shell1").title).toBe("shell1");
    expect(calls.some(c => c.method === "pty.kill" || c.method === "pty.remove")).toBe(false);
    await click("打开终端");
    expect(screen.getByLabelText("终端抽屉").textContent).toContain("shell2");
    await act(async () => push("event.pty_removed", { origin_node_id: "local", pty_id: "p2" }));
    expect(screen.queryByLabelText("终端抽屉")).toBeNull();
    expect(screen.queryByLabelText("打开会话 shell2")).toBeNull();
    expect(button("切换到 新对话").getAttribute("aria-pressed")).toBe("true");
  });

  it("stops a running unopened chat using its replayed turn and confirms queued work before deletion", async () => {
    const { calls } = await mountApp({ threads: [{ ...chat, status: "running" }], replies: {
      "thread.subscribe": [{ thread_id: "chat", turn_id: "run", seq: 1, event_kind: "turn_started", payload: {}, created_at_ms: 1 }],
      "thread.queue_list": { thread_id: "chat", items: [{
        queue_id: "q", position: 1, thread_id: "chat", text: "queued", status: "queued",
        frozen_config: {}, attachments: [], created_at_ms: 1, updated_at_ms: 1,
      }] },
      "thread.delete": { thread_id: "chat", deleted: true },
    } });
    menu("打开会话 Codex · chat");
    await choose("停止运行");
    expect(calls).toContainEqual({ method: "thread.cancel", params: { thread_id: "chat", turn_id: "run", target_node_id: "local" } });
    menu("打开会话 Codex · chat");
    await choose("永久删除…");
    expect(screen.getByRole("dialog").textContent).toContain("1 条排队消息");
    await click("停止并删除");
    expect(calls).toContainEqual({ method: "thread.delete", params: { thread_id: "chat", target_node_id: "local", force: true } });
  });

  it("drops a deleted active chat, its subscription and preferences, falling back to the draft", async () => {
    const { push, storage } = await mountApp({ threads: [chat], initialStorage: {
      "hitch.sidebar.prefs": JSON.stringify({ unreadThreadIds: ["chat"], pinnedThreadIds: ["chat"] }),
    } });
    await click("新建 Agent 对话");
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "保留我" } });
    await click("打开会话 Codex · chat");
    await act(async () => push("event.thread_deleted", { origin_node_id: "local", thread_id: "chat" }));
    expect(screen.queryByText("Codex · chat")).toBeNull();
    expect(screen.getByDisplayValue("保留我")).toBeTruthy();
    expect(storage.get(WORKSPACE_TABS_STORAGE_KEY)).not.toContain('"threadId":"chat"');
    expect(JSON.parse(storage.get("hitch.sidebar.prefs")!)).toMatchObject({ pinnedThreadIds: [], unreadThreadIds: [] });
  });

  it("removes exited terminals without force and ignores a stale refresh, retaining failed rows", async () => {
    const { calls, replies } = await mountApp({ terminals: [exited], replies: { "pty.remove": new Error("设备不可达") } });
    expect(menu("打开会话 shell")).toEqual(["打开", "更改终端标题…", "交接…", "复制终端 ID", "彻底清除"]);
    await choose("彻底清除");
    expect(screen.getByRole("alert").textContent).toContain("设备不可达");
    replies["pty.remove"] = { pty_id: "p", removed: true };
    await click("彻底清除 shell");
    expect(calls.filter(c => c.method === "pty.remove").map(c => c.params))
      .toEqual(Array(2).fill({ target_node_id: "local", pty_id: "p" }));
    expect(screen.queryByLabelText("打开会话 shell")).toBeNull();
    await click("网格主机");
    const before = calls.filter(c => c.method === "pty.list").length;
    await click("刷新主机列表");
    expect(calls.filter(c => c.method === "pty.list").length).toBeGreaterThan(before);
    await click("工作区");
    expect(screen.queryByLabelText("打开会话 shell")).toBeNull();
  });

  it("closes just the running view, then stops and removes only after confirmation", async () => {
    const { calls } = await mountApp({ terminals: [shell], replies: {
      "pty.attach": { ...shell, snapshot_base64: "" }, "pty.remove": { pty_id: "p", removed: true },
    } });
    menu("打开会话 shell");
    await choose("打开");
    expect(menu("切换到 shell")).toEqual(["更改终端标题…", "交接…", "复制终端 ID", "停止终端", "关闭标签", "彻底清除"]);
    await choose("关闭标签");
    menu("打开会话 shell");
    await choose("彻底清除");
    expect(calls.some(c => ["pty.remove", "pty.kill"].includes(c.method))).toBe(false);
    await click("停止并清除");
    expect(calls).toContainEqual({ method: "pty.remove", params: { pty_id: "p", target_node_id: "local", force: true } });
    expect(screen.queryByLabelText("打开会话 shell")).toBeNull();
  });

  it("keeps the remote terminal until its owner confirms the right ID", async () => {
    const { calls, replies } = await mountApp({ replies: {
      "hosts.list": { servers: [{ node_id: "remote", alias: "Workstation", online: true }], ssh_targets: [] },
      "pty.list": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote" ? [{ ...shell, origin_node_id: "remote" }] : [],
      "pty.remove": { pty_id: "other", removed: true },
    } });
    menu("打开会话 shell");
    await choose("彻底清除");
    expect(screen.getByRole("dialog").textContent).toContain("Workstation");
    await click("停止并清除");
    expect(screen.getByRole("alert").textContent).toContain("设备未确认");
    expect(screen.getByLabelText("打开会话 shell")).toBeTruthy();
    replies["pty.remove"] = { pty_id: "p", removed: true };
    await click("停止并清除");
    expect(calls.filter(c => c.method === "pty.remove").map(c => c.params))
      .toEqual(Array(2).fill({ pty_id: "p", target_node_id: "remote", force: true }));
    expect(screen.queryByLabelText("打开会话 shell")).toBeNull();
  });

  it("clears the active PTY and its custom title on a matching broadcast only", async () => {
    const { storage, push } = await mountApp({ terminals: [shell], initialStorage: {
      "hitch.sidebar.prefs": JSON.stringify({ terminalCustomTitles: { p: "custom" }, pinnedTerminalIds: ["p"] }),
    }, replies: { "pty.attach": { ...shell, snapshot_base64: "" } } });
    await click("打开会话 custom");
    await act(async () => push("event.pty_removed", { origin_node_id: "other", pty_id: "p" }));
    expect(button("切换到 custom").title).toBe("custom");
    await act(async () => push("event.pty_removed", { origin_node_id: "local", pty_id: "p" }));
    expect(screen.queryByText("custom")).toBeNull();
    expect(storage.get(WORKSPACE_TABS_STORAGE_KEY)).not.toContain("pty/p");
    expect(JSON.parse(storage.get("hitch.sidebar.prefs")!)).toMatchObject({ terminalCustomTitles: {}, pinnedTerminalIds: [] });
  });

  it("keeps remote kill available on view disconnect", async () => {
    const exitedListener = vi.spyOn(HitchRpcClient.prototype, "onPtyExited");
    const { push, calls } = await mountApp({ replies: {
      "hosts.list": { servers: [{ node_id: "remote", alias: "Workstation", online: true }], ssh_targets: [] },
      "pty.list": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote" ? [{ ...shell, origin_node_id: "remote" }] : [],
    } });
    const disconnected = { origin_node_id: "remote", pty_id: "p", exit_code: null, reason: "disconnected" } as const;
    await act(async () => {
      push("event.pty_exited", disconnected);
      // The protocol filters disconnects before callbacks, so exercise the UI guard directly too.
      exitedListener.mock.calls[0]![0](disconnected);
    });
    menu("打开会话 shell");
    await choose("停止终端");
    expect(calls).toContainEqual({ method: "pty.kill", params: { pty_id: "p", target_node_id: "remote" } });
    expect(button("打开会话 shell").textContent).toContain("已退出");
  });

  it("rejects initial list replies overtaken by deletion broadcasts", async () => {
    let chats!: (rows: ThreadSummary[]) => void;
    let ptys!: (rows: PtySessionSummary[]) => void;
    const { push } = await mountApp({ replies: {
      "thread.list": new Promise<ThreadSummary[]>(resolve => { chats = resolve; }),
      "pty.list": new Promise<PtySessionSummary[]>(resolve => { ptys = resolve; }),
    } });
    await act(async () => {
      push("event.thread_deleted", { origin_node_id: "local", thread_id: "chat" });
      push("event.pty_removed", { origin_node_id: "local", pty_id: "p" });
      chats([chat]);
      ptys([shell]);
    });
    expect(screen.queryByLabelText("打开会话 Codex · chat")).toBeNull();
    expect(screen.queryByLabelText("打开会话 shell")).toBeNull();
  });
});

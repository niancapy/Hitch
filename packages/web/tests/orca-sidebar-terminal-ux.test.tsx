import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  BotRecord,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadEvent,
  ThreadSummary,
} from "@hitch/protocol";
import { App } from "../src/App";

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
    "pty.kill": null,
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
        const body = value instanceof Error ? { error: { code: -32603, message: value.message } } : { result: value };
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

  return { calls, replies, socket, push };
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
const withCli = { ...group, members: [{ member_id: "cli", member_kind: "bot", bot_host_node_id: "local" }] };

it("opens a group, merges delayed history and live messages, and posts all and named mentions", async () => {
  let resolveHistory!: (rows: unknown[]) => void;
  const message = {
    group_id: "oss", message_id: "2", body_md: "收到更新", created_at_ms: 2,
    sender_id: "cli", sender_name: "CLI-Bot", sender_kind: "bot", mentions: [], chain_depth: 1,
  };
  const { calls, push } = await mountApp({ bots: [cli], replies: {
    "group.list": [group],
    "group.list_messages": new Promise(resolve => { resolveHistory = resolve; }),
    "group.post_message": (params: { body_md: string }) => ({
      ...message, ...params, sender_kind: "human", sender_id: "owner", message_id: params.body_md,
    }),
  } });
  expect(calls).toContainEqual({ method: "group.list", params: {} });
  // Groups live directly inside Bots section (collapsed strip & expanded list) with zero standalone 群聊 section
  expect(screen.queryByRole("region", { name: "群聊列表" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "展开 Bots" }));
  fireEvent.click(screen.getByRole("button", { name: /开源项目群/ }));
  expect(calls).toContainEqual({ method: "group.list_messages", params: { group_id: "oss", limit: 100 } });
  act(() => {
    push("event.group_updated", withCli);
    push("event.group_message_received", message);
  });
  expect(screen.getByText("收到更新")).toBeTruthy();
  await act(async () => resolveHistory([{ ...message, message_id: "1", body_md: "历史通知" }, message]));
  expect(screen.getByText("历史通知")).toBeTruthy();
  expect(screen.getAllByText("收到更新")).toHaveLength(1);
  const panel = within(screen.getByLabelText("跨设备 Bot 群聊"));
  for (const [body, id] of [["@all 更新", "all"], ["@CLI-Bot 报告", "cli"]]) {
    fireEvent.change(panel.getByLabelText("群聊消息输入"), { target: { value: body } });
    await act(async () => { fireEvent.click(panel.getByRole("button", { name: "发送" })); });
    expect(calls).toContainEqual({ method: "group.post_message",
      params: { group_id: "oss", body_md: body, mentions: [id] } });
  }
  const botsRegion = screen.getByRole("region", { name: "Bots 列表" });
  fireEvent.click(within(botsRegion).getByRole("button", { name: /CLI-Bot/ }));
  expect(screen.queryByLabelText("跨设备 Bot 群聊")).toBeNull();
});

it("creates a group from the sidebar and adds and removes a bot", async () => {
  const { calls } = await mountApp({ bots: [cli], replies: {
    "group.create": group, "group.list_messages": [],
    "group.add_member": withCli, "group.remove_member": group,
  } });
  fireEvent.click(screen.getByRole("button", { name: "新建 Bot、群聊或文件夹" }));
  fireEvent.click(screen.getByRole("menuitem", { name: "新建群聊" }));
  fireEvent.change(screen.getByLabelText("群名称"), { target: { value: "开源项目群" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "创建群聊" })); });
  expect(calls).toContainEqual({ method: "group.create", params: { name: "开源项目群", description: "" } });
  const panel = within(screen.getByLabelText("跨设备 Bot 群聊"));
  fireEvent.click(panel.getByRole("button", { name: /添加成员/ }));
  await act(async () => { fireEvent.click(panel.getByRole("button", { name: /CLI-Bot/ })); });
  await act(async () => { fireEvent.click(panel.getByRole("button", { name: "移除 CLI-Bot" })); });
  for (const method of ["group.add_member", "group.remove_member"]) {
    expect(calls).toContainEqual({ method, params: { group_id: "oss", member_kind: "bot", member_id: "cli" } });
  }
  expect(panel.queryByLabelText("移除 CLI-Bot")).toBeNull();
});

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
      fireEvent.click(screen.getByRole("button", { name: "变更" }));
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
      replies: {
        "pty.attach": ({ pty_id }: { pty_id: string }) => ({ ...(pty_id === "pty-a" ? pty1 : pty2), snapshot_base64: "" }),
      },
    });

    // Right-click pty-a in sidebar -> opens context menu -> click "关闭"
    const ptyABtn = screen.getByRole("button", { name: /^zsh\s*运行中$/ });
    fireEvent.contextMenu(ptyABtn.closest(".sidebar-terminal-row")!, { clientX: 60, clientY: 360 });
    const menu = screen.getByRole("menu");
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^关闭\s*(⌘W|Ctrl\+W)$/ }));
    });

    expect(calls).toContainEqual({ method: "pty.kill", params: { target_node_id: "local", pty_id: "pty-a" } });
    expect(screen.queryByRole("button", { name: /^zsh\s*运行中$/ })).toBeNull();

    // Inline × close button on pty-b also kills and removes it
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭终端 bash" }));
    });
    expect(calls).toContainEqual({ method: "pty.kill", params: { target_node_id: "local", pty_id: "pty-b" } });
    expect(screen.queryByRole("button", { name: /^bash\s*运行中$/ })).toBeNull();
  });

  it("renders Orca 3-layer sidebar (Bots avatar strip -> Projects -> nested Sessions) in App", async () => {
    const bot: BotRecord = {
      bot_id: "b-1",
      name: "运维助手",
      host_node_id: "local",
      visible_nodes: ["local"],
      default_profile: "default",
      home_thread_id: null,
      last_active_at_ms: 1_700_000_000_000,
      sleep_status: "awake",
      soul_sha256: "1",
      memory_sha256: "2",
      deleted: false,
      last_hlc_key: "1",
    };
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
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/Users/dev/Hitch",
      last_seq: 0,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };

    await mountApp({ bots: [bot], projects: [project], mounts: [mount], threads: [thread] });

    const botsRegion = screen.getByRole("region", { name: "Bots 列表" });
    expect(botsRegion).toBeTruthy();
    const projectRegion = screen.getByRole("region", { name: "项目 Hitch" });
    expect(within(projectRegion).getByRole("button", { name: "Codex · t-hitch-" })).toBeTruthy();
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
    expect(screen.getByRole("region", { name: "Bots 列表" })).toBeTruthy();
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

    const { calls } = await mountApp({
      threads: [threadA, threadB],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => {
          if (thread_id === "t-b") return new Error("subscribe B failed");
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

    // Select Thread A first
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-a" }));
    });

    // Right-click Thread B and choose "交给 Bot / 移交"
    const rowB = screen.getByRole("button", { name: "Codex · t-b" }).closest(".orca-session-row")!;
    fireEvent.contextMenu(rowB, { clientX: 80, clientY: 200 });
    const menu = screen.getByRole("menu");
    await act(async () => {
      fireEvent.click(within(menu).getByRole("menuitem", { name: "交给 Bot / 移交" }));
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
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-a" }));
    });
    const okRowB = screen.getByRole("button", { name: "Codex · t-b" }).closest(".orca-session-row")!;
    fireEvent.contextMenu(okRowB, { clientX: 80, clientY: 200 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "交给 Bot / 移交" }));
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

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "在 remote-repo 新建对话" }));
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
      }),
    );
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
      replies: {
        "pty.attach": { ...pty1, snapshot_base64: "" },
        "pty.kill": new Error("kill permission denied"),
      },
    });

    // Activate pty-fail
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^zsh\s*运行中$/ }));
    });

    // Attempt close -> pty.kill fails -> entry MUST stay and error alert MUST appear
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭终端 zsh" }));
    });
    expect(screen.getByRole("button", { name: /^zsh\s*运行中$/ })).toBeTruthy();
    expect(screen.getAllByRole("alert").some(el => el.textContent?.includes("kill permission denied"))).toBe(true);

    // Now allow pty.kill to succeed -> closes and falls back cleanly to valid draft composer (never blank)
    replies["pty.kill"] = null;
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭终端 zsh" }));
    });
    expect(screen.queryByRole("button", { name: /^zsh\s*运行中$/ })).toBeNull();
    expect(screen.getByRole("textbox", { name: "消息" })).toBeTruthy();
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
    const row = screen.getByRole("button", { name: "Codex · t-ctx" }).closest(".orca-session-row")!;
    fireEvent.contextMenu(row, { clientX: 50, clientY: 120 });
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
      fireEvent.click(screen.getByRole("button", { name: "变更" }));
    });
    expect(screen.getByRole("alert").textContent).toContain("Internal error");
    expect(screen.queryByText(/当前对话未绑定 Git 仓库/)).toBeNull();

    // 2. Unbound thread -> return to 工作区 -> DiffEmptyState -> click bind button -> MUST switch to new blank draft with workspace selector
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-unboun" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "变更" }));
    });
    const bindBtn = screen.getByRole("button", { name: /前往.*绑定/ });
    await act(async () => {
      fireEvent.click(bindBtn);
    });
    // Blank draft exposes directory selector button in Composer ("选择工作目录" / workspace selector)
    expect(screen.getByRole("button", { name: /选择工作目录|工作目录/ })).toBeTruthy();
  });

  it("P1-6: thread menu includes 查看变更, surfaces clipboard copy error, and Bot mute suppresses background permission notifications", async () => {
    const bot: BotRecord = {
      bot_id: "bot-muted",
      name: "静默助手",
      host_node_id: "local",
      visible_nodes: ["local"],
      default_profile: "default",
      home_thread_id: "t-bot-home",
      last_active_at_ms: 1_700_000_000_000,
      sleep_status: "awake",
      soul_sha256: "1",
      memory_sha256: "2",
      deleted: false,
      last_hlc_key: "1",
    };
    const botThread: ThreadSummary = {
      thread_id: "t-bot-home",
      origin_node_id: "local",
      trace_id: "tr-bot",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: "bot-muted",
      adapter: { slot: "codex" },
      workspace_path: "/Users/dev/bot-repo",
      last_seq: 1,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const onBackgroundPermission = vi.fn();

    const { push } = await mountApp({
      bots: [bot],
      threads: [botThread],
      onBackgroundPermission,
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

    // 1. Thread context menu has "查看变更" and opens Diff page
    const threadRow = screen.getByRole("button", { name: "Codex · t-bot-ho" }).closest(".orca-session-row")!;
    fireEvent.contextMenu(threadRow, { clientX: 60, clientY: 200 });
    const threadMenu = screen.getByRole("menu");
    expect(within(threadMenu).getByRole("menuitem", { name: "查看变更" })).toBeTruthy();

    // 2. Clipboard copy failure surfaces alert instead of silent swallow
    fireEvent.mouseEnter(within(threadMenu).getByRole("menuitem", { name: /复制/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitem", { name: "复制会话 ID" }));
    });
    expect(screen.getByRole("alert").textContent).toContain("clipboard denied");

    // 3. Mute Bot via context menu -> suppresses background permission notifications for that Bot's thread
    const botChip = screen.getByRole("button", { name: "打开 Bot 静默助手" });
    fireEvent.contextMenu(botChip, { clientX: 40, clientY: 60 });
    const botMenu = screen.getByRole("menu");
    fireEvent.click(within(botMenu).getByRole("menuitem", { name: "静音通知" }));

    await act(async () => {
      push("event.permission_requested", {
        request_id: "perm-1",
        thread_id: "t-bot-home",
        turn_id: "turn-1",
        origin_node_id: "local",
        tool_name: "shell",
        tool_input: {},
        risk_level: "high",
        options: [{ option_id: "allow_once", label: "允许" }],
        created_at_ms: 1_700_000_000_000,
      });
    });
    expect(onBackgroundPermission).not.toHaveBeenCalled();

    // Unmuting restores background permission notifications
    fireEvent.contextMenu(botChip, { clientX: 40, clientY: 60 });
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "取消静音通知" }));
    await act(async () => {
      push("event.permission_requested", {
        request_id: "perm-2",
        thread_id: "t-bot-home",
        turn_id: "turn-1",
        origin_node_id: "local",
        tool_name: "shell",
        tool_input: {},
        risk_level: "high",
        options: [{ option_id: "allow_once", label: "允许" }],
        created_at_ms: 1_700_000_000_001,
      });
    });
    expect(onBackgroundPermission).toHaveBeenCalledTimes(1);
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

    // 1. Select local thread A first so snapshotRef is locked to "local"
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-loc-a" }));
    });

    // 2. Right-click remote thread B and open Handoff dialog
    const rowB = screen.getByRole("button", { name: "Codex · t-rem-b" }).closest(".orca-session-row")!;
    fireEvent.contextMenu(rowB, { clientX: 80, clientY: 220 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "交给 Bot / 移交" }));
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

    // 1. Open local thread tab
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-local-" }));
    });
    const tabsNav = screen.getByRole("navigation", { name: "会话标签" });
    const localTabBtn = within(tabsNav).getByRole("button", { name: /^Chat Worker · Codex · t-local-/ });
    expect(localTabBtn.getAttribute("aria-pressed")).toBe("true");

    // 2. Click '+' on remote project -> remote prepareNodeLoad starts and stays in-flight
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "在 remote-slow-repo 新建对话" }));
    });
    expect(screen.getByText("正在切换目标设备…")).toBeTruthy();
    expect((screen.getByRole("textbox", { name: "消息" }) as HTMLTextAreaElement).disabled).toBe(true);

    // 3. While remote load is pending, user clicks back on the already-open local tab
    await act(async () => {
      fireEvent.click(localTabBtn);
    });

    // 4. BEFORE remote snapshot resolves, returning to local tab MUST immediately unlock input and allow sending
    expect(screen.queryByText("正在切换目标设备…")).toBeNull();
    expect(within(tabsNav).getByRole("button", { name: /^Chat Worker · Codex · t-local-/ }).getAttribute("aria-pressed")).toBe("true");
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

    expect(within(tabsNav).getByRole("button", { name: /^Chat Worker · Codex · t-local-/ }).getAttribute("aria-pressed")).toBe("true");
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

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "在 remote-err-repo 新建对话" }));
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

    let resolveKillZsh!: (value: null) => void;
    const killZshPromise = new Promise<null>(resolve => {
      resolveKillZsh = resolve;
    });

    await mountApp({
      terminals: [ptyZsh, ptyBash],
      replies: {
        "pty.attach": ({ pty_id }: { pty_id: string }) => ({
          ...(pty_id === "pty-zsh" ? ptyZsh : ptyBash),
          snapshot_base64: "",
        }),
        "pty.kill": ({ pty_id }: { pty_id: string }) => (pty_id === "pty-zsh" ? killZshPromise : null),
      },
    });

    // 1. Open both zsh and bash tabs, then leave bash active
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^zsh\s*运行中$/ }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /^bash\s*运行中$/ }));
    });
    const tabsNav = screen.getByRole("navigation", { name: "会话标签" });
    expect(within(tabsNav).getByRole("button", { name: /^Shell · bash/ }).getAttribute("aria-pressed")).toBe("true");

    // 2. Close zsh in the background while bash is active -> pty.kill(pty-zsh) is in flight
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "关闭终端 zsh" }));
    });

    // 3. Before pty.kill resolves, user switches active tab from bash to zsh
    await act(async () => {
      fireEvent.click(within(tabsNav).getByRole("button", { name: /^Shell · zsh/ }));
    });
    expect(within(tabsNav).getByRole("button", { name: /^Shell · zsh/ }).getAttribute("aria-pressed")).toBe("true");

    // 4. pty.kill(pty-zsh) finishes -> MUST read latest selected id/terminals and fall back to bash (never 0 visible panes)
    await act(async () => {
      resolveKillZsh(null);
      await Promise.resolve();
    });

    expect(screen.queryByRole("button", { name: /^zsh\s*运行中$/ })).toBeNull();
    const visiblePanes = Array.from(document.querySelectorAll(".session-pane")).filter(
      el => !(el as HTMLElement).hidden,
    );
    expect(visiblePanes.length).toBeGreaterThan(0);
    expect(visiblePanes[0]!.getAttribute("aria-label")).toContain("bash");
    expect(within(tabsNav).getByRole("button", { name: /^Shell · bash/ }).getAttribute("aria-pressed")).toBe("true");
  });
});

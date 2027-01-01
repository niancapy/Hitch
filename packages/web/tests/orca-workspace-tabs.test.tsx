import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadSummary,
} from "@hitch/protocol";
import { App } from "../src/App";

vi.mock("@hitch/ui-terminal", () => ({
  HitchTerminalPane: ({ ptyId, title }: { ptyId?: string; title?: string }) => (
    <div data-testid="terminal-view-pane">Terminal Mock {ptyId ?? title ?? ""}</div>
  ),
}));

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
  default_model: "gpt-5.4",
  default_effort: "medium",
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

function makeSettings(node_id = "local", display_name = "MacBook-Pro"): NodeSettingsSnapshot {
  return {
    node_id,
    display_name,
    os_arch: "darwin-aarch64",
    daemon_version: "2.0.0",
    config_revision: 1,
    worktree_root: "/Users/dev/worktrees",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 0,
    daily_api_cap_usd: 15,
    builtin_pi_providers: [],
    agent_configs: [
      { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true },
      { ...baseSlot, adapter: { slot: "builtin_pi" }, label: "Builtin Pi", enabled: true, default_model: "claude-sonnet" },
    ],
    agent_probes: [],
  };
}

const sampleProjects: ProjectSummary[] = [
  {
    project_id: "proj-hitch",
    name: "Hitch",
    conventions_path: null,
    max_auto_cycles: 3,
    verify_commands: [],
    mount_count: 2,
    active_issue_count: 0,
    last_hlc_key: "1",
  },
];

const sampleMounts: ProjectMount[] = [
  {
    mount_id: "mnt-mac",
    label: "Mac 主仓库",
    project_id: "proj-hitch",
    node_id: "local",
    role: "primary-dev",
    local_path: "/Users/dev/Code/Hitch",
    strategy_kind: "in_place_exclusive",
    worktree_include: [],
    setup_commands: [],
    verify_commands: [],
    deleted: false,
    last_hlc_key: "1",
  },
  {
    mount_id: "mnt-win",
    label: "Win 构建机",
    project_id: "proj-hitch",
    node_id: "remote-win",
    role: "primary-dev",
    local_path: "E:\\WorkSpace\\Hitch",
    strategy_kind: "in_place_exclusive",
    worktree_include: [],
    setup_commands: [],
    verify_commands: [],
    deleted: false,
    last_hlc_key: "2",
  },
];

const existingMacThread: ThreadSummary = {
  thread_id: "thr-mac-1",
  origin_node_id: "local",
  trace_id: "tr-1",
  thread_kind: "direct",
  project_id: "proj-hitch",
  mount_id: "mnt-mac",
  issue_id: null,
  bot_id: null,
  adapter: { slot: "codex" },
  permission_mode: "ask",
  workspace_path: "/Users/dev/Code/Hitch",
  last_seq: 1,
  status: "idle",
  created_at_ms: 1_700_000_000_000,
  updated_at_ms: 1_700_000_010_000,
};

async function mountApp(options: {
  compact?: boolean;
  initialStorage?: Record<string, string>;
  replies?: Record<string, unknown>;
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
  vi.stubGlobal("matchMedia", (query: string) =>
    Object.assign(new EventTarget(), { matches: Boolean(options.compact && query.includes("max-width")), addListener: vi.fn(), removeListener: vi.fn() }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

  let createdThreadSeq = 0;
  let createdPtySeq = 0;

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
    "project.list": sampleProjects,
    "mount.list": sampleMounts,
    "turn.continuation_list": { continuations: [] },
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-29",
        today_spent_usd: 0,
        daily_cap_usd: 15,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": {
      local_node_id: "local",
      local_display_name: "MacBook-Pro",
      servers: [{ node_id: "remote-win", alias: "WinDev", endpoint_url: "ws://dev.test:9400/mesh",
        active_path: "direct_ws", online: true, latency_ms: 31, daemon_version: "2.0.0",
        enabled_agents: [{ slot: "codex" }], reconnect_on_launch: true }],
      ssh_targets: [],
    },
    "node.settings_get": (params?: { target_node_id?: string }) =>
      params?.target_node_id === "remote-win"
        ? makeSettings("remote-win", "WinDev")
        : makeSettings("local", "MacBook-Pro"),
    "node.builtin_pi_providers_get": (params?: { target_node_id?: string }) => ({
      node_id: params?.target_node_id ?? "local",
      config_revision: 1,
      providers: [],
    }),
    "node.agents_probe": [],
    "agent.capabilities_refresh": {
      entries: [
        {
          adapter_slot: "codex",
          capability_source_version: "1",
          models: ["gpt-5.4"],
          modes: [],
          has_model_select: true,
          authority: "authoritative",
          stale_reason: null,
          probed_at_ms: 1,
        },
      ],
      degraded_slots: [],
    } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": [existingMacThread],
    "thread.subscribe": [],
    "thread.unsubscribe": { ok: true },
    "thread.queue_list": { items: [] },
    "thread.create": (params: Record<string, unknown>) => ({
      thread_id: `thr-created-${++createdThreadSeq}`,
      origin_node_id: params.target_node_id,
      trace_id: `tr-created-${createdThreadSeq}`,
      thread_kind: "direct",
      project_id: params.project_id ?? null,
      mount_id: params.mount_id ?? undefined,
      issue_id: null,
      bot_id: null,
      adapter: params.adapter,
      permission_mode: params.permission_mode ?? "ask",
      workspace_path: params.workspace_path ?? null,
      last_seq: 0,
      status: "idle",
      created_at_ms: 1_700_000_100_000,
      updated_at_ms: 1_700_000_100_000,
    }),
    "thread.turn": { turn_id: "turn-1" },
    "pty.spawn": (params: Record<string, unknown>): PtySessionSummary => ({
      pty_id: `pty-created-${++createdPtySeq}`,
      origin_node_id: String(params.target_node_id ?? "local"),
      session_kind: params.session_kind as PtySessionSummary["session_kind"],
      title: "zsh",
      project_id: (params.project_id as string | null) ?? null,
      mount_id: (params.mount_id as string | null) ?? null,
      cwd: String(params.cwd ?? "/Users/dev/Code/Hitch"),
      cols: 100,
      rows: 30,
      current_byte_offset: 0,
      running: true,
      exit_code: null,
    }),
    "pty.kill": { ok: true },
    "pty.attach": { snapshot_base64: "", current_byte_offset: 0, running: true, exit_code: null },
    "pty.detach": { ok: true },
    "inbox.list": [],
    "mount.upsert": (params: Record<string, unknown>) => ({
      ...params,
      deleted: false,
      last_hlc_key: "hlc-new",
    }),
    ...(options.replies ?? {}),
  };

  const calls: { method: string; params: unknown }[] = [];
  type MockSocket = {
    onmessage: null | ((message: { data: string }) => void);
    onopen: null | (() => void);
    onclose: null | (() => void);
    close: ReturnType<typeof vi.fn>;
    send: (data: string | Uint8Array) => void;
  };
  const createSocket = (): MockSocket => {
    const socket: MockSocket = {
      onmessage: null,
      onopen: null,
      onclose: null,
      close: vi.fn(),
      send(data: string | Uint8Array) {
        if (typeof data !== "string") return;
        const { id, method, params } = JSON.parse(data);
        calls.push({ method, params });
        const reply = replies[method];
        const result = typeof reply === "function" ? reply(params) : reply;
        function respond(value: unknown) {
          const response = value instanceof Error ? { error: { code: -32000, message: value.message } } : { result: value };
          socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, ...response }) });
        }
        if (result instanceof Promise) void result.then(respond);
        else respond(result);
      },
    };
    queueMicrotask(() => socket.onopen?.());
    return socket;
  };

  render(<App socketFactory={createSocket as unknown as () => WebSocket} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  return { calls, storage };
}

describe("Item 83 W2-A: Orca Workspaces, Per-Workspace Tabs & Alma Chat Integration", () => {
  it("switches workspaces with isolated tabs, creates Agent draft tab with mount_id/project_id, and opens terminal directly in main pane (never trapped in drawer)", async () => {
    const { calls } = await mountApp();

    // Select Mac 主仓库 workspace
    fireEvent.click(screen.getByRole("button", { name: "工作区 Mac 主仓库" }));
    await act(async () => { await Promise.resolve(); });

    // Empty state shown for Mac 主仓库
    expect(screen.getByRole("region", { name: "工作区 Mac 主仓库 空态" })).toBeTruthy();

    // Click '+' in tab bar -> 新建 Agent 对话
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /新建 Agent 对话/ }));
    await act(async () => { await Promise.resolve(); });

    // Workspace-locked Composer: read-only context bar, no free dir switcher
    expect(screen.queryByRole("button", { name: /选择工作目录/ })).toBeNull();
    expect(within(screen.getByLabelText("运行上下文")).getByText("Code/Hitch")).toBeTruthy();

    // Send first message -> creates thread with mount_id + project_id + workspace_path and promotes draft tab in-place
    const textarea = screen.getByLabelText("消息");
    fireEvent.change(textarea, { target: { value: "帮我检查构建状态" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const createCall = calls.find(c => c.method === "thread.create");
    expect(createCall?.params).toMatchObject({
      target_node_id: "local",
      project_id: "proj-hitch",
      mount_id: "mnt-mac",
      workspace_path: "/Users/dev/Code/Hitch",
    });

    // Click '+' in tab bar -> 新建终端 -> opens directly as main-area terminal tab (NO 终端抽屉!)
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /新建终端/ }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const spawnCall = calls.find(c => c.method === "pty.spawn");
    expect(spawnCall?.params).toMatchObject({
      target_node_id: "local",
      project_id: "proj-hitch",
      mount_id: "mnt-mac",
      cwd: "/Users/dev/Code/Hitch",
    });
    expect(screen.queryByLabelText("终端抽屉")).toBeNull();
    expect(await within(screen.getByRole("main")).findByTestId("terminal-view-pane")).toBeTruthy();

    // Switch to Win 构建机 workspace -> completely isolated tab bar (empty state)
    fireEvent.click(screen.getByRole("button", { name: "工作区 Win 构建机" }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole("region", { name: "工作区 Win 构建机 空态" })).toBeTruthy();
    expect(screen.queryByTestId("terminal-view-pane")).toBeNull();

    // Switch back to Mac 主仓库 -> terminal tab seamlessly restored
    fireEvent.click(screen.getByRole("button", { name: "工作区 Mac 主仓库" }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId("terminal-view-pane")).toBeTruthy();

    // Close terminal tab via '×' -> calls pty.kill
    fireEvent.click(screen.getByRole("button", { name: "关闭 zsh" }));
    await act(async () => { await Promise.resolve(); });
    expect(calls.some(c => c.method === "pty.kill")).toBe(true);

    // Close chat tab via middle-click -> thread stays in history and can be reopened via '+' recent threads
    // P0-2: tab title derives from safe backend summary/events rather than raw unsanitized prompt text.
    const chatTab = screen.getByRole("button", { name: "Codex · thr-crea" }).closest(".ws-tab")!;
    expect(localStorage.getItem("hitch.workspace.tabs.v1") ?? "").not.toContain("帮我检查构建状态");
    fireEvent(chatTab, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("region", { name: "工作区 Mac 主仓库 空态" })).toBeTruthy();

    // Reopen existing thread from '+' menu
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    const menu = screen.getByRole("menu", { name: "新建标签页菜单" });
    expect(within(menu).getByRole("menuitem", { name: /Codex · thr-mac-/ })).toBeTruthy();
  });

  it("creates a new workspace via project '+' button with CreateWorkspaceDialog and persists label via mount.upsert", async () => {
    const { calls } = await mountApp();

    fireEvent.click(screen.getByRole("button", { name: "在 Hitch 新建工作区" }));
    await act(async () => { await Promise.resolve(); });

    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "remote-win" } });
    fireEvent.change(screen.getByLabelText("工作区目录路径"), { target: { value: "D:\\Repos\\Hitch-CI" } });
    fireEvent.change(screen.getByLabelText("工作区名称"), { target: { value: "Win CI 工作区" } });
    fireEvent.click(screen.getByRole("button", { name: "创建工作区" }));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const upsertCall = calls.find(c => c.method === "mount.upsert");
    expect(upsertCall?.params).toMatchObject({
      project_id: "proj-hitch",
      node_id: "remote-win",
      local_path: "D:\\Repos\\Hitch-CI",
      label: "Win CI 工作区",
    });
    expect(screen.getByRole("button", { name: "工作区 Win CI 工作区" })).toBeTruthy();
  });
});

it("Orca mirrors open sessions between the collapsible project tree and the top tabs", async () => {
  await mountApp();
  fireEvent.click(screen.getByRole("button", { name: "工作区 Mac 主仓库" }));
  fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "草稿一" } });
  fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
  fireEvent.click(screen.getByRole("menuitem", { name: /新建 Agent 对话/ }));
  const group = () => within(screen.getByRole("group", { name: "Mac 主仓库 下的会话" }));
  const tabs = within(screen.getByRole("navigation", { name: "会话标签" }));
  fireEvent.click(group().getAllByRole("button", { name: "切换到 新对话" })[0]!);
  expect(screen.getByDisplayValue("草稿一")).toBeTruthy();
  expect(tabs.getAllByRole("button", { name: "新对话" })[0]!.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(tabs.getAllByRole("button", { name: "新对话" })[1]!);
  expect(group().getAllByRole("button", { name: "切换到 新对话" })[1]!.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "收起 Mac 主仓库 的会话" }));
  expect(screen.queryByRole("group", { name: "Mac 主仓库 下的会话" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "展开 Mac 主仓库 的会话" }));
  fireEvent.click(group().getAllByRole("button", { name: "关闭标签 新对话" })[1]!);
  expect(tabs.getAllByRole("button", { name: "新对话" })).toHaveLength(1);
  expect(screen.getByDisplayValue("草稿一")).toBeTruthy();
});

it("leaves Escape to the IME until composition ends", async () => {
  await mountApp();
  const hosts = screen.getByRole("button", { name: "网格主机" });
  await act(async () => fireEvent.click(hosts));
  fireEvent.keyDown(window, { key: "Escape", isComposing: true });
  expect(hosts.getAttribute("aria-pressed")).toBe("true");
  fireEvent.keyDown(window, { key: "Escape" });
  expect(screen.getByRole("button", { name: "工作区" }).getAttribute("aria-pressed")).toBe("true");
});

it.each([
  ["重命名工程", "project.upsert"],
  ["重命名别名 Mac 主仓库", "mount.upsert"],
])("discards only the failed %s error when cancelling back to management", async (action, method) => {
  await mountApp({ replies: { [method]: new Error("名称冲突"), "mount.delete": { deleted: false } } });
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const panel = () => within(screen.getByRole("dialog", { name: "工程工作区管理" }));
  click("管理 Hitch 工程工作区");
  click(action);
  click("保存名称");
  await act(async () => click("关闭"));
  expect(screen.getByRole("alert").textContent).toContain("名称冲突");
  click("取消");
  expect(panel().queryByRole("alert")).toBeNull();
  click("解绑 Mac 主仓库");
  await act(async () => click("确认解绑"));
  expect(panel().getByRole("alert").textContent).toContain("挂载点删除失败");
  click(action);
  click("取消");
  expect(panel().getByRole("alert").textContent).toContain("挂载点删除失败");
});

it("removes only the unbound mount from hidden and collapsed preferences after successful deletion", async () => {
  const prefs = { hiddenWorkspaceIds: ["mnt-mac", "mnt-win"], collapsedWorkspaceIds: ["mnt-win", "mnt-mac"] };
  const { storage } = await mountApp({
    initialStorage: { "hitch.sidebar.prefs": JSON.stringify(prefs) },
    replies: { "mount.delete": vi.fn().mockReturnValueOnce({ deleted: false }).mockReturnValue({ deleted: true }) },
  });
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const saved = () => JSON.parse(storage.get("hitch.sidebar.prefs")!);
  click("管理 Hitch 工程工作区");
  click("解绑 Mac 主仓库");
  await act(async () => click("确认解绑"));
  expect(saved()).toEqual(prefs);
  await act(async () => click("确认解绑"));
  expect(saved()).toEqual({ hiddenWorkspaceIds: ["mnt-win"], collapsedWorkspaceIds: ["mnt-win"] });
});

it("Orca manages only the selected project's mounts and locks a newly bound remote draft", async () => {
  const { calls } = await mountApp({ replies: { "mount.delete": { deleted: true } } });
  const manage = () => fireEvent.click(screen.getByRole("button", { name: "管理 Hitch 工程工作区" }));
  const panel = () => within(screen.getByRole("dialog", { name: "工程工作区管理" }));
  manage();
  expect(panel().getByText("/Users/dev/Code/Hitch")).toBeTruthy();
  expect(panel().getByText("直连 · 31 ms")).toBeTruthy();
  fireEvent.click(panel().getByRole("button", { name: "隐藏 Mac 主仓库" }));
  fireEvent.click(panel().getByText("完成"));
  expect(screen.queryByRole("button", { name: "工作区 Mac 主仓库" })).toBeNull();
  manage();
  fireEvent.click(panel().getByRole("button", { name: "恢复 Mac 主仓库" }));
  fireEvent.click(panel().getByRole("button", { name: "重命名别名 Mac 主仓库" }));
  fireEvent.change(screen.getByLabelText("新工作区名称"), { target: { value: "开发" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "保存名称" })));
  expect(calls).toContainEqual({ method: "mount.upsert", params: expect.objectContaining({ mount_id: "mnt-mac", label: "开发", node_id: "local" }) });
  fireEvent.click(panel().getByRole("button", { name: "解绑 开发" }));
  await act(async () => fireEvent.click(panel().getByText("确认解绑")));
  expect(calls).toContainEqual({ method: "mount.delete", params: { mount_id: "mnt-mac" } });
  expect(panel().queryByText("/Users/dev/Code/Hitch")).toBeNull();
  await act(async () => fireEvent.click(panel().getByText("绑定设备位置")));
  fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "remote-win" } });
  fireEvent.change(screen.getByLabelText("工作区目录路径"), { target: { value: "D:\\CI" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "创建工作区" })));
  expect(screen.getByRole("button", { name: "工作区 CI" }).getAttribute("aria-pressed")).toBe("true");
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" })));
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "检查 CI" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "发送" })));
  expect(calls).toContainEqual({ method: "thread.create", params: expect.objectContaining({
    target_node_id: "remote-win", project_id: "proj-hitch", workspace_path: "D:\\CI",
  }) });
});

it("shows TUI engine icons and models, and keeps dismissible spawn errors local to the dialog", async () => {
  const missing = "找不到 codex，请在设备设置中检查命令路径。";
  const invalid = "工作目录不存在，请检查挂载路径。";
  const { calls } = await mountApp({ replies: {
    "pty.spawn": vi.fn().mockReturnValueOnce(new Error(missing)).mockReturnValue(new Error(invalid)),
  } });
  const open = async () => {
    fireEvent.click(screen.getByRole("button", { name: "在 Mac 主仓库 新建会话或终端" }));
    await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "新建 TUI Worker" })); });
    return within(screen.getByRole("dialog", { name: "新建 TUI Worker" }));
  };
  const dialog = await open();
  const codex = dialog.getByRole("button", { name: "Codex" });
  expect(codex.querySelectorAll("svg")).toHaveLength(2);
  expect(codex.textContent).toContain("gpt-5.4");
  await act(async () => { fireEvent.click(codex); });
  expect(dialog.getByRole("alert").textContent).toContain(missing);
  expect(calls).toContainEqual({ method: "pty.spawn", params: expect.objectContaining({
    target_node_id: "local", cwd: "/Users/dev/Code/Hitch", mount_id: "mnt-mac", project_id: "proj-hitch",
    initial_cols: 100, initial_rows: 30, create_new_worktree: false,
    session_kind: { kind: "agent_tui_worker", adapter: { slot: "codex" }, model: "gpt-5.4", effort: "medium", extra_args: [] },
  }) });
  await act(async () => { fireEvent.click(dialog.getByRole("button", { name: "Hitch Agent" })); });
  expect(dialog.queryByText(missing)).toBeNull();
  expect(dialog.getByRole("alert").textContent).toContain(invalid);
  fireEvent.click(dialog.getByRole("button", { name: "关闭错误" }));
  expect(dialog.queryByRole("alert")).toBeNull();
  await act(async () => { fireEvent.click(codex); });
  expect(dialog.getByRole("alert").textContent).toContain(invalid);
  fireEvent.click(dialog.getByRole("button", { name: "关闭" }));
  expect(screen.queryByText(invalid)).toBeNull();
  expect((await open()).queryByRole("alert")).toBeNull();
});

it("Orca opens a separate resizable drawer and targets a different workspace's TUI without borrowing its chat node", async () => {
  const { calls } = await mountApp();
  const button = (name: string) => screen.getByRole("button", { name });
  await act(async () => { fireEvent.click(button("工作区 Mac 主仓库")); });
  fireEvent.click(button("新建 Agent 对话"));
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "保留在 Mac" } });
  expect(screen.queryByLabelText("终端抽屉")).toBeNull();
  await act(async () => { fireEvent.click(button("打开终端")); });
  expect(screen.getByLabelText("终端抽屉").closest(".stage-drawer")).toBeTruthy();
  expect(screen.getByDisplayValue("保留在 Mac")).toBeTruthy();
  const grip = screen.getByRole("separator", { name: "调整终端高度" });
  fireEvent.pointerDown(grip, { clientY: 520 });
  fireEvent.pointerMove(window, { clientY: 480 });
  fireEvent.pointerUp(window);
  expect(grip.getAttribute("aria-valuenow")).toBe("300");
  fireEvent.doubleClick(grip);
  expect(grip.getAttribute("aria-valuenow")).toBe("260");
  fireEvent.click(button("查看 Diff"));
  const diff = screen.getByRole("separator", { name: "调整检查器宽度" });
  fireEvent.pointerDown(diff, { clientX: 860 });
  fireEvent.pointerMove(window, { clientX: 800 });
  fireEvent.pointerUp(window);
  expect(diff.getAttribute("aria-valuenow")).toBe("420");
  fireEvent.doubleClick(diff);
  expect(diff.getAttribute("aria-valuenow")).toBe("360");
  fireEvent.click(button("在 Win 构建机 新建会话或终端"));
  await act(async () => { fireEvent.click(screen.getByRole("menuitem", { name: "新建 TUI Worker" })); });
  const engines = within(screen.getByRole("dialog", { name: "新建 TUI Worker" }));
  await act(async () => { fireEvent.click(engines.getByRole("button", { name: "Codex" })); });
  expect(calls.filter(c => c.method === "pty.spawn").map(c => c.params)).toEqual([
    expect.objectContaining({ target_node_id: "local", mount_id: "mnt-mac", session_kind: { kind: "plain_shell", shell_override: null } }),
    expect.objectContaining({ target_node_id: "remote-win", mount_id: "mnt-win", cwd: "E:\\WorkSpace\\Hitch",
      session_kind: expect.objectContaining({ kind: "agent_tui_worker", adapter: { slot: "codex" } }) }),
  ]);
  expect(button("工作区 Win 构建机").getAttribute("aria-pressed")).toBe("true");
  expect(screen.queryByLabelText("终端抽屉")).toBeNull();
  await act(async () => { fireEvent.click(button("后退")); });
  expect(screen.getByDisplayValue("保留在 Mac")).toBeTruthy();
  expect(screen.getByLabelText("终端抽屉")).toBeTruthy();
});

it("Orca preserves project settings on rename and never lists another project's paths", async () => {
  const project = { ...sampleProjects[0], conventions_path: "rules.md", max_auto_cycles: 6, verify_commands: ["pnpm test"] };
  const { calls } = await mountApp({ replies: {
    "project.list": [project, { ...project, project_id: "other", name: "Other" }],
    "mount.list": [...sampleMounts, { ...sampleMounts[0], project_id: "other", mount_id: "other-path", local_path: "/other" }],
    "project.upsert": (params: object) => ({ ...params, last_hlc_key: "2" }),
  } });
  fireEvent.click(screen.getByRole("button", { name: "管理 Hitch 工程工作区" }));
  const panel = within(screen.getByRole("dialog", { name: "工程工作区管理" }));
  expect(panel.queryByText("/other")).toBeNull();
  fireEvent.click(panel.getByRole("button", { name: "重命名工程" }));
  fireEvent.change(screen.getByLabelText("新项目名称"), { target: { value: "Hitch Next" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "保存名称" })); });
  expect(calls).toContainEqual({ method: "project.upsert", params: {
    project_id: "proj-hitch", name: "Hitch Next", conventions_path: "rules.md", max_auto_cycles: 6, verify_commands: ["pnpm test"],
  } });
  expect(within(screen.getByRole("dialog", { name: "工程工作区管理" })).getByText("Hitch Next")).toBeTruthy();
});

it("Orca closes the compact sheet before opening project management or a quick-create menu", async () => {
  await mountApp({ compact: true });
  const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  click("工作区");
  click("管理 Hitch 工程工作区");
  expect(document.querySelector(".sheet.left")).toBeNull();
  expect(screen.getByRole("dialog", { name: "工程工作区管理" })).toBeTruthy();
  click("完成");
  click("工作区");
  click("在 Mac 主仓库 新建会话或终端");
  expect(document.querySelector(".sheet.left")).toBeNull();
  fireEvent.click(screen.getByRole("menuitem", { name: "新建 Agent 对话" }));
  fireEvent.change(screen.getByLabelText("消息"), { target: { value: "窄屏草稿" } });
  click("网格主机");
  click("工作区");
  expect(document.querySelector(".sheet.left")).toBeNull();
  expect(screen.getByDisplayValue("窄屏草稿")).toBeTruthy();
});

describe("workspace modes and creation", () => {
  const button = (name: string) => screen.getByRole("button", { name });
  const click = async (name: string) => act(async () => { fireEvent.click(button(name)); });
  const menuItem = (name: string) => screen.getByRole("menuitem", { name });
  const custom: NodeAgentSlotConfig = { ...baseSlot, adapter: { slot: "custom_acp", slot_id: "lab" }, label: "Lab" };
  const local = makeSettings();
  local.agent_configs.push(custom, { ...baseSlot, adapter: { slot: "omp" }, label: "OMP", enabled: false },
    { ...custom, adapter: { slot: "custom_acp", slot_id: "dev" }, label: "Dev", tui_command: "dev-cli" });
  const remote = { ...makeSettings("remote-win", "WinDev"), agent_configs: [
    { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", default_model: "sonnet" },
  ] } satisfies NodeSettingsSnapshot;

  it("loads creation engines for an uncached remote chat from the tab plus menu", async () => {
    const { calls } = await mountApp({
      initialStorage: { "hitch.workspace.tabs.v1": JSON.stringify({
        "mnt-win": { activeTabId: "unavailable", tabs: [
          { id: "unavailable", kind: "chat", threadId: "unavailable", nodeId: "remote-win" },
        ] },
      }) },
      replies: { "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
        target_node_id === "remote-win" ? remote : local },
    });
    await click("工作区 Win 构建机");
    expect(button("切换到对话视图").getAttribute("aria-pressed")).toBe("true");
    await click("新建标签页");
    expect(calls).toContainEqual({ method: "node.settings_get", params: { target_node_id: "remote-win" } });
    expect(menuItem("Claude 对话").textContent).toBe("Claude 对话");
    expect(within(screen.getByRole("menu")).queryByText(/Codex/)).toBeNull();
  });

  it("loads creation engines in an empty remote workspace when full node sync fails", async () => {
    await mountApp({ replies: {
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote-win" ? remote : local,
      "node.builtin_pi_providers_get": ({ target_node_id }: { target_node_id: string }) =>
        target_node_id === "remote-win" ? new Error("providers unavailable") : { node_id: "local", providers: [] },
    } });
    await click("工作区 Win 构建机");
    const empty = within(screen.getByLabelText("工作区 Win 构建机 空态"));
    expect(empty.queryByText(/正在加载引擎|Codex/)).toBeNull();
    expect(empty.getByRole("button", { name: "Claude TUI" }).textContent).toBe("Claude TUI");
  });

  it("dismisses the open menu in Composer before opening the terminal picker", async () => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    await mountApp();
    await click("新建 Agent 对话");
    await click("更多操作");
    const menu = screen.getByRole("menu", { name: "更多操作" });
    fireEvent.keyDown(menu, { code: "Backslash", key: "|", ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("dialog", { name: "选择终端或 TUI Agent" })).toBeTruthy();
    expect(menu.isConnected).toBe(false);
  });

  it("retries a failed terminal preview from the empty workspace", async () => {
    let failed = true;
    await mountApp({ replies: {
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
        target_node_id === "remote-win" ? (failed ? new Error("unavailable") : remote) : local,
    } });
    await click("工作区 Win 构建机");
    const empty = within(screen.getByLabelText("工作区 Win 构建机 空态"));
    expect(empty.getByRole("status").textContent).toBe("无法加载目标设备引擎");
    failed = false;
    await click("重试加载引擎");
    expect(empty.getByRole("button", { name: "Claude 对话" }).textContent).toBe("Claude 对话");
    expect(empty.queryByText(/Codex/)).toBeNull();
  });

  it.each(["新建标签页", "快速新建", "新建 TUI Worker"])("retries a failed terminal preview on %s", async entry => {
    let failed = true;
    await mountApp({ replies: {
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
        target_node_id === "remote-win" ? (failed ? new Error("temporarily unavailable") : remote) : local,
    } });
    await click("在 Win 构建机 新建会话或终端");
    await act(async () => { fireEvent.click(menuItem("新建终端")); });
    await click("新建标签页");
    expect(menuItem("无法加载目标设备引擎").textContent).toBe("无法加载目标设备引擎");
    failed = false;
    if (entry === "新建 TUI Worker") {
      await act(async () => { fireEvent.click(menuItem(entry)); });
      const picker = within(screen.getByRole("dialog", { name: entry }));
      expect(picker.getByRole("button", { name: "Claude" }).textContent).toContain("sonnet");
    } else {
      fireEvent.keyDown(window, { key: "Escape" });
      await click(entry);
      expect(menuItem("Claude TUI").textContent).toBe("Claude TUI");
    }
    expect(screen.queryByText(/Codex TUI/)).toBeNull();
  });

  it("keeps Shell selected when remote engines arrive during keyboard navigation", async () => {
    let resolve!: (node: NodeSettingsSnapshot) => void;
    const pending = new Promise<NodeSettingsSnapshot>(done => { resolve = done; });
    const { calls } = await mountApp({ replies: {
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote-win" ? pending : local,
    } });
    await click("在 Win 构建机 新建会话或终端");
    const menu = screen.getByRole("menu");
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(menuItem("新建终端").classList.contains("is-active")).toBe(true);
    await act(async () => { resolve(remote); });
    expect(menuItem("Claude 对话").textContent).toBe("Claude 对话");
    await act(async () => { fireEvent.keyDown(menu, { key: "Enter" }); });
    expect(calls.find(c => c.method === "pty.spawn")?.params).toMatchObject({
      target_node_id: "remote-win", mount_id: "mnt-win", session_kind: { kind: "plain_shell" },
    });
  });

  it("falls back to local creation in Home after the selected remote goes offline", async () => {
    let online = true;
    const { calls } = await mountApp({ replies: {
      "hosts.list": () => ({ local_node_id: "local", local_display_name: "MacBook-Pro", ssh_targets: [],
        servers: [{ node_id: "remote-win", alias: "WinDev", endpoint_url: "ws://dev.test:9400/mesh",
          online, active_path: "direct_ws", enabled_agents: [], daemon_version: "2.0.0" }] }),
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote-win" ? remote : local,
    } });
    await click("工作区 Win 构建机");
    expect(button("Claude 对话").textContent).toBe("Claude 对话");
    online = false;
    await click("网格主机");
    await click("刷新主机列表");
    await click("工作区");
    await click("Home");
    expect((button("新建 Agent 对话") as HTMLButtonElement).disabled).toBe(false);
    await click("切换到终端视图");
    const picker = screen.getByRole("dialog", { name: "选择终端或 TUI Agent" });
    expect(within(picker).getByRole("button", { name: "Codex" }).textContent).toContain("gpt-5.4");
    fireEvent.keyDown(picker, { key: "Escape" });
    await click("切换到对话视图");
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "local only" } });
    await click("发送");
    expect(calls.find(c => c.method === "thread.create")?.params).toMatchObject({
      target_node_id: "local", mount_id: null, adapter: { slot: "codex" },
    });
  });

  it("keeps the Home shortcut shell in its resolved workspace", async () => {
    const { calls } = await mountApp();
    await act(async () => { fireEvent.keyDown(window, { ctrlKey: true, code: "Backquote", key: "`" }); });
    expect(calls.find(c => c.method === "pty.spawn")?.params).toMatchObject({ cwd: null, mount_id: null });
    expect(button("工作区 Mac 主仓库").getAttribute("aria-pressed")).toBe("true");
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByLabelText("终端抽屉")).toBeNull();
  });

  it("keeps a Home shell visible when its returned cwd belongs to a mount", async () => {
    const { calls } = await mountApp();
    await click("切换到终端视图");
    await click("普通终端 (Shell)");
    expect(calls.find(c => c.method === "pty.spawn")?.params).toMatchObject({ mount_id: null, cwd: null });
    expect(button("工作区 Mac 主仓库").getAttribute("aria-pressed")).toBe("true");
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
    expect(await within(screen.getByRole("main")).findByTestId("terminal-view-pane")).toBeTruthy();
  });

  it("offers Shell first and only runnable TUIs, independently from the drawer", async () => {
    const { calls } = await mountApp({ replies: { "node.settings_get": local } });
    await click("工作区 Mac 主仓库");
    await click("打开终端");
    await click("切换到终端视图");
    const dialog = within(screen.getByRole("dialog", { name: "选择终端或 TUI Agent" }));
    const choices = dialog.getAllByRole("button").filter(b => b.getAttribute("aria-label") !== "关闭");
    expect(choices[0]?.textContent).toContain("普通终端 (Shell)");
    expect(dialog.queryByRole("button", { name: "Lab" })).toBeNull();
    expect(dialog.queryByRole("button", { name: "OMP" })).toBeNull();
    expect(dialog.getByRole("button", { name: "Dev" }).textContent).toContain("gpt-5.4");
    expect(calls.filter(c => c.method === "pty.spawn")).toHaveLength(1);
    await act(async () => { fireEvent.click(choices[0]!); });
    expect(calls.filter(c => c.method === "pty.spawn").at(-1)?.params).toMatchObject({
      mount_id: "mnt-mac", session_kind: { kind: "plain_shell" },
    });
    const drawer = within(screen.getByLabelText("终端抽屉"));
    expect(await drawer.findByTestId("terminal-view-pane")).toBeTruthy();
    expect(screen.getAllByTestId("terminal-view-pane")).toHaveLength(2);
    expect(document.querySelectorAll(".session-pane")).toHaveLength(1);
  });

  it("remembers each mode's last active tab and falls back after closing it", async () => {
    const { calls } = await mountApp();
    await click("工作区 Mac 主仓库");
    await click("切换到对话视图");
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "first" } });
    for (const action of ["新建 Agent 对话", "新建终端", "新建终端"]) {
      await click("新建标签页");
      await act(async () => { fireEvent.click(menuItem(action)); });
    }
    const tabs = within(screen.getByRole("navigation", { name: "会话标签" }));
    fireEvent.click(tabs.getAllByRole("button", { name: "新对话" })[0]!);
    fireEvent.click(tabs.getAllByRole("button", { name: "zsh" })[0]!);
    await click("切换到对话视图");
    expect(screen.getByDisplayValue("first")).toBe(document.activeElement);
    await click("Home");
    await click("切换到对话视图");
    await click("工作区 Mac 主仓库");
    await click("切换到终端视图");
    expect(tabs.getAllByRole("button", { name: "zsh" })[0]!.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(tabs.getAllByRole("button", { name: "关闭 新对话" })[0]!);
    await click("切换到对话视图");
    expect(tabs.getAllByRole("button", { name: "新对话" }).map(b => b.getAttribute("aria-pressed"))).toEqual(["true"]);
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
    expect(calls.filter(c => c.method === "pty.spawn")).toHaveLength(2);
  });

  it("shares enabled ACP, Shell and TUI choices across empty state, both plus menus and context menu", async () => {
    const { calls } = await mountApp({ replies: { "node.settings_get": local } });
    await click("工作区 Mac 主仓库");
    const row = button("工作区 Mac 主仓库").closest(".orca-workspace-row")!;
    for (const entry of ["空态", "快速新建", "在 Mac 主仓库 新建会话或终端", "右键", "新建标签页"]) {
      if (entry === "右键") fireEvent.contextMenu(row);
      else if (entry !== "空态") await click(entry);
      const empty = entry === "空态";
      const panel = within(empty ? screen.getByLabelText("工作区 Mac 主仓库 空态") : screen.getByRole("menu"));
      const items = panel.getAllByRole(empty ? "button" : "menuitem").map(b => b.textContent);
      expect(items).toEqual(expect.arrayContaining(["新建 Agent 对话", "Lab 对话", "新建终端", "Codex TUI", "Dev TUI"]));
      expect(items.join(" ")).not.toMatch(/Lab TUI|OMP/);
      if (entry !== "新建标签页") fireEvent.keyDown(window, { key: "Escape" });
    }
    fireEvent.click(menuItem("Hitch Agent 对话"));
    expect(calls.some(c => c.method === "thread.create")).toBe(false);
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "test" } });
    await click("发送");
    expect(calls.find(c => c.method === "thread.create")?.params).toMatchObject({
      mount_id: "mnt-mac", adapter: { slot: "builtin_pi" },
    });
  });

  it("ignores late menu replies and launches directly on the remote mount even from a local draft", async () => {
    let resolve!: (node: NodeSettingsSnapshot) => void;
    const pending = new Promise<NodeSettingsSnapshot>(done => { resolve = done; });
    let delayed = true;
    const { calls } = await mountApp({ replies: {
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
        target_node_id === "remote-win" ? (delayed ? pending : remote) : local,
    } });
    await click("新建 Agent 对话");
    await click("在 Win 构建机 新建会话或终端");
    expect(within(screen.getByRole("menu")).queryByText(/Codex/)).toBeNull();
    expect(calls).toContainEqual({ method: "node.settings_get", params: { target_node_id: "remote-win" } });
    fireEvent.keyDown(window, { key: "Escape" });
    await click("快速新建");
    await act(async () => { delayed = false; resolve(remote); });
    expect(menuItem("Codex 对话").textContent).toBe("Codex 对话");
    expect(screen.queryByRole("menuitem", { name: "Claude TUI" })).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    await act(async () => { fireEvent.contextMenu(button("工作区 Win 构建机").closest(".orca-workspace-row")!); });
    expect(menuItem("Claude 对话").textContent).toBe("Claude 对话");
    expect(screen.queryByRole("menuitem", { name: "Codex 对话" })).toBeNull();
    await act(async () => { fireEvent.click(menuItem("Claude TUI")); });
    expect(calls.find(c => c.method === "pty.spawn")?.params).toMatchObject({
      target_node_id: "remote-win", mount_id: "mnt-win", cwd: "E:\\WorkSpace\\Hitch",
      session_kind: { kind: "agent_tui_worker", adapter: { slot: "claude" }, model: "sonnet" },
    });
    await click("新建标签页");
    expect(menuItem("Claude 对话").textContent).toBe("Claude 对话");
    expect(screen.queryByRole("menuitem", { name: "Codex 对话" })).toBeNull();
    await act(async () => { fireEvent.click(menuItem("Claude 对话")); });
    expect(calls.some(c => c.method === "thread.create")).toBe(false);
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "remote" } });
    await click("发送");
    expect(calls.find(c => c.method === "thread.create")?.params).toMatchObject({
      target_node_id: "remote-win", mount_id: "mnt-win", adapter: { slot: "claude" },
    });
  });

  it("drops a remote engine disabled in settings while the workspace shows a terminal", async () => {
    const disabled = { ...remote, config_revision: 2, agent_configs: [{ ...remote.agent_configs[0]!, enabled: false }] };
    await mountApp({ replies: {
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) => target_node_id === "remote-win" ? remote : local,
      "node.settings_patch": disabled,
    } });
    await click("在 Win 构建机 新建会话或终端");
    await act(async () => { fireEvent.click(menuItem("Claude TUI")); });
    await click("设备设置");
    const devices = within(screen.getByRole("navigation", { name: "设置设备" }));
    await act(async () => { fireEvent.click(devices.getByRole("button", { name: /WinDev/ })); });
    await act(async () => { fireEvent.click(screen.getByRole("switch", { name: "Claude" })); });
    expect(screen.getByRole("switch", { name: "Claude" }).getAttribute("aria-checked")).toBe("false");
    await click("工作区");
    await click("新建标签页");
    expect(within(screen.getByRole("menu")).queryAllByText(/Claude|Codex/)).toHaveLength(0);
  });

  it("cancels a delayed remote draft when the user reselects terminal mode", async () => {
    let resolve!: (node: NodeSettingsSnapshot) => void;
    const pending = new Promise<NodeSettingsSnapshot>(done => { resolve = done; });
    let delayed = false;
    const { calls } = await mountApp({ replies: {
      "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
        target_node_id === "remote-win" ? (delayed ? pending : remote) : local,
    } });
    await click("在 Win 构建机 新建会话或终端");
    await act(async () => { fireEvent.click(menuItem("Claude TUI")); });
    delayed = true;
    await click("切换到对话视图");
    expect(calls).toContainEqual({ method: "node.builtin_pi_providers_get", params: { target_node_id: "remote-win" } });
    await click("切换到终端视图");
    await act(async () => { resolve(remote); });
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByLabelText("消息")).toBeNull();
  });

  it("follows a draft promoted in the background instead of jumping to the last chat", async () => {
    let resolve!: (thread: ThreadSummary) => void;
    const pending = new Promise<ThreadSummary>(done => { resolve = done; });
    const { calls } = await mountApp({ replies: { "thread.create": () => pending, "thread.prompt": "turn" } });
    await click("工作区 Mac 主仓库");
    await click("新建终端");
    for (let i = 0; i < 2; i++) {
      await click("新建标签页");
      fireEvent.click(menuItem("新建 Agent 对话"));
    }
    const tabs = within(screen.getByRole("navigation", { name: "会话标签" }));
    fireEvent.click(tabs.getAllByRole("button", { name: "新对话" })[0]!);
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "first" } });
    await click("发送");
    await click("切换到终端视图");
    await act(async () => { resolve({ ...existingMacThread, thread_id: "promoted" }); });
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
    await click("切换到对话视图");
    expect(tabs.getByRole("button", { name: "Codex · promoted" }).getAttribute("aria-pressed")).toBe("true");
    expect(calls.find(c => c.method === "thread.subscribe")?.params).toMatchObject({ thread_id: "promoted" });
  });

  it("does not create a draft from the mode switch on an offline mount", async () => {
    const { calls } = await mountApp({
      initialStorage: { "hitch.workspace.tabs.v1": JSON.stringify({
        "mnt-win": { activeTabId: "pty/r", tabs: [{ id: "pty/r", kind: "terminal", ptyId: "r", nodeId: "remote-win" }] },
      }) },
      replies: { "hosts.list": { local_node_id: "local", local_display_name: "Mac", servers: [], ssh_targets: [] } },
    });
    await click("工作区 Win 构建机");
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
    const before = calls.length;
    await click("切换到对话视图");
    expect(calls.slice(before).some(c => c.method === "node.settings_get")).toBe(false);
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
  });

  it.each(["offline", "mismatched snapshot"])("never offers local engines on a remote mount with %s", async failure => {
    const offline = failure === "offline";
    const { calls } = await mountApp({ replies: {
      "node.settings_get": local,
      ...(offline && { "hosts.list": { local_node_id: "local", local_display_name: "Mac", servers: [], ssh_targets: [] } }),
    } });
    await act(async () => { fireEvent.contextMenu(button("工作区 Win 构建机").closest(".orca-workspace-row")!); });
    const menu = within(screen.getByRole("menu"));
    expect(menu.queryByText(/Codex|Hitch Agent|Lab/)).toBeNull();
    expect(menu.getByText(offline ? "目标设备离线或不可用" : "无法加载目标设备引擎")).toBeTruthy();
    expect((menuItem("新建终端") as HTMLButtonElement).disabled).toBe(offline);
    expect(calls.some(c => c.method === "node.settings_get" &&
      (c.params as { target_node_id: string }).target_node_id === "remote-win")).toBe(!offline);
  });

  it.each(["MacIntel", "Win32"])("uses only the exact studio shortcut on %s and respects dialogs", async platform => {
    vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
    await mountApp();
    await click("工作区 Mac 主仓库");
    const mac = platform === "MacIntel";
    const keys = { code: "Backslash", key: "|", shiftKey: true, metaKey: mac, ctrlKey: !mac };
    expect(fireEvent.keyDown(window, { ...keys, ctrlKey: !keys.ctrlKey, metaKey: !keys.metaKey })).toBe(true);
    expect(fireEvent.keyDown(window, { code: "Backslash", ctrlKey: true })).toBe(true);
    expect(fireEvent.keyDown(window, { ...keys, altKey: true })).toBe(true);
    await click("打开命令面板");
    expect(fireEvent.keyDown(window, keys)).toBe(true);
    fireEvent.keyDown(screen.getByRole("dialog", { name: "命令面板" }), { key: "Escape" });
    expect(fireEvent.keyDown(window, keys)).toBe(false);
    const picker = screen.getByRole("dialog", { name: "选择终端或 TUI Agent" });
    expect(fireEvent.keyDown(window, keys)).toBe(true);
    await act(async () => { fireEvent.click(within(picker).getByRole("button", { name: "普通终端 (Shell)" })); });
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
    expect(fireEvent.keyDown(window, keys)).toBe(false);
    expect(button("切换到对话视图").getAttribute("aria-pressed")).toBe("true");
    expect(fireEvent.keyDown(window, keys)).toBe(false);
    expect(button("切换到终端视图").getAttribute("aria-pressed")).toBe("true");
    await click("网格主机");
    expect(fireEvent.keyDown(window, keys)).toBe(true);
  });
});

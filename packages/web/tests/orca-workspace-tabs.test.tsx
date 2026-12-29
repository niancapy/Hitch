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
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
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
      servers: [{ node_id: "remote-win", display_name: "WinDev", online: true, os_arch: "windows-x86_64", daemon_version: "2.0.0", last_seen_ms: 1 }],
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
      session_kind: { kind: "plain_shell", shell_override: null },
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
        socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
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
    expect(screen.getByTestId("terminal-view-pane")).toBeTruthy();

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

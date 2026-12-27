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
} = {}) {
  const storage = new Map<string, string>();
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
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "node.agents_probe": [],
    "agent.capabilities_refresh": { entries: [], degraded_slots: [] } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "inbox.list": [],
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

  render(<App socketFactory={() => socket as unknown as WebSocket} />);
  await act(async () => socket.onopen!());

  return { calls, replies, socket };
}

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
});

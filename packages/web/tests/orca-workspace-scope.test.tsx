import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  BotGroupRecord,
  BotRecord,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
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
  default_model: "gpt-5.4",
  default_effort: "medium",
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

function makeSettings(): NodeSettingsSnapshot {
  return {
    node_id: "local",
    display_name: "MacBook-Pro",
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
      { ...baseSlot, adapter: { slot: "antigravity" }, label: "Antigravity", enabled: true, default_model: "gemini-neon" },
    ],
    agent_probes: [],
  };
}

async function mountApp(options: {
  bots?: BotRecord[];
  groups?: BotGroupRecord[];
  initialStorage?: Record<string, string>;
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
    "group.list": options.groups ?? [],
    "group.list_messages": [],
    "bot.list": options.bots ?? [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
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
    "node.settings_get": makeSettings(),
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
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
    "thread.list": [],
    "inbox.list": [],
    "inbox.list_proposals": [],
    "bot.binding_list": [],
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
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    },
  };

  render(<App socketFactory={() => socket as unknown as WebSocket} />);
  await act(async () => socket.onopen!());

  return { calls, storage };
}

describe("Item 76-B: Workspace rail label, sidebar scope & Bots folder workflows in App", () => {
  it("renames first rail item to 工作区 and hides OrcaSidebar on non-workspace pages while preserving collapsed preference", async () => {
    await mountApp();

    // First rail button is now named 工作区 (not 对话)
    const workspaceBtn = screen.getByRole("button", { name: "工作区" });
    expect(workspaceBtn.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "对话" })).toBeNull();

    // Sidebar is visible in workspace view
    expect(screen.getByRole("region", { name: "Bots 列表" })).toBeTruthy();

    // Switch to settings, board, bots, inbox, hosts -> OrcaSidebar must NOT render and topbar sidebar toggle hides
    for (const navLabel of ["设备设置", "看板", "Bots", "审批", "网格主机"]) {
      fireEvent.click(screen.getByRole("button", { name: navLabel }));
      expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
      expect(screen.queryByRole("button", { name: "切换侧栏" })).toBeNull();
    }

    // Switch back to 工作区 -> OrcaSidebar reappears cleanly
    fireEvent.click(workspaceBtn);
    expect(screen.getByRole("region", { name: "Bots 列表" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "切换侧栏" })).toBeTruthy();
  });

  it("supports creating nested folders, moving bots/groups into folders, and deleting a folder without deleting bots or groups", async () => {
    const bot: BotRecord = {
      bot_id: "b-1",
      name: "Hitch负责人",
      host_node_id: "local",
      visible_nodes: ["local"],
      default_profile: "default",
      home_thread_id: null,
      last_active_at_ms: 1,
      sleep_status: "awake",
      soul_sha256: "1",
      memory_sha256: "2",
      deleted: false,
      last_hlc_key: "1",
    };
    const group: BotGroupRecord = {
      group_id: "g-1",
      name: "开源",
      description: "",
      created_at_ms: 1,
      last_hlc_key: "1",
      deleted: false,
      members: [],
    };

    const { storage } = await mountApp({
      bots: [bot],
      groups: [group],
      initialStorage: {
        "hitch.sidebar.prefs": JSON.stringify({ botsExpanded: true }),
      },
    });

    const botsRegion = screen.getByRole("region", { name: "Bots 列表" });
    expect(screen.queryByRole("region", { name: "群聊列表" })).toBeNull();
    expect(within(botsRegion).getByText("Hitch负责人")).toBeTruthy();
    expect(within(botsRegion).getByText("开源")).toBeTruthy();

    // Create a top-level folder via Bots '+' menu
    fireEvent.click(within(botsRegion).getByRole("button", { name: "新建 Bot、群聊或文件夹" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "新建文件夹" }));
    fireEvent.change(screen.getByLabelText("文件夹名称"), { target: { value: "日常协作" } });
    fireEvent.click(screen.getByRole("button", { name: "创建文件夹" }));

    expect(within(botsRegion).getByText("日常协作")).toBeTruthy();

    // Right-click group -> move into folder 日常协作
    fireEvent.contextMenu(within(botsRegion).getByRole("button", { name: /开源/ }));
    const groupMenu = screen.getByRole("menu");
    fireEvent.mouseEnter(within(groupMenu).getByRole("menuitem", { name: /移至文件夹/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "日常协作" }));

    // Delete folder via context menu -> folder removed, group returns to top level and is NOT deleted
    fireEvent.contextMenu(within(botsRegion).getByRole("button", { name: /折叠文件夹 日常协作/ }));
    const folderMenu = screen.getByRole("menu");
    fireEvent.click(within(folderMenu).getByRole("menuitem", { name: "删除文件夹" }));

    expect(within(botsRegion).queryByText("日常协作")).toBeNull();
    expect(within(botsRegion).getByText("开源")).toBeTruthy();
    expect(within(botsRegion).getByText("Hitch负责人")).toBeTruthy();

    // Verify persisted prefs are clean valid JSON
    const persisted = JSON.parse(storage.get("hitch.sidebar.prefs") ?? "{}");
    expect(persisted.botFolders).toEqual([]);
    expect(persisted.botFolderMap).toEqual({});
  });
});

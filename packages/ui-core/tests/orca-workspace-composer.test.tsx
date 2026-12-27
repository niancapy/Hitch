import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BotGroupRecord,
  BotRecord,
  CachedAgentCapability,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
} from "@hitch/protocol";
import {
  canMoveBotFolderToParent,
  Composer,
  deleteBotFolderReparenting,
  OrcaSidebar,
  sanitizeOrcaSidebarPreferences,
  type OrcaSidebarPreferences,
} from "../src";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

const baseSlot: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  default_model: "gpt-5.4",
  default_effort: "high",
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

const snapshot: NodeSettingsSnapshot = {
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
  builtin_pi_providers: [
    {
      name: "openai",
      api: "openai-completions",
      base_url: "https://api.openai.com/v1",
      models: ["gpt-4.1"],
      has_api_key: true,
    },
  ],
  agent_configs: [
    { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true, default_model: "gpt-5.4", default_effort: "high" },
    { ...baseSlot, adapter: { slot: "antigravity" }, label: "Antigravity", enabled: true, default_model: "gemini-neon", default_effort: "medium" },
    { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: true, default_model: "claude-sonnet-4", default_effort: "low" },
    { ...baseSlot, adapter: { slot: "builtin_pi" }, label: "BuiltinPi", enabled: true, default_model: null, default_effort: null },
    { ...baseSlot, adapter: { slot: "system_pi" }, label: "SystemPi", enabled: true, default_model: null, default_effort: null },
  ],
  agent_probes: [],
};

const richCapabilities: CachedAgentCapability[] = [
  {
    adapter_slot: "codex",
    capability_source_version: "1",
    models: ["gpt-5.4", "gpt-5.4-mini"],
    modes: [],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1,
  },
  {
    adapter_slot: "antigravity",
    capability_source_version: "1",
    models: ["gemini-neon", "gemini-carbon"],
    modes: [],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1,
  },
  {
    adapter_slot: "claude",
    capability_source_version: "1",
    models: [],
    modes: [],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1,
  },
];

const botAlpha: BotRecord = {
  bot_id: "bot-1",
  name: "Hitch负责人",
  host_node_id: "local",
  visible_nodes: ["local"],
  default_profile: "default",
  home_thread_id: null,
  last_active_at_ms: 1_700_000_000_000,
  sleep_status: "awake",
  soul_sha256: "a",
  memory_sha256: "b",
  deleted: false,
  last_hlc_key: "1",
};

const groupOss: BotGroupRecord = {
  group_id: "grp-1",
  name: "开源项目群",
  description: "跨节点协作",
  created_at_ms: 1_700_000_000_000,
  last_hlc_key: "1",
  deleted: false,
  members: [
    {
      group_id: "grp-1",
      member_id: "bot-1",
      member_kind: "bot",
      bot_host_node_id: "local",
      muted: false,
      joined_at_ms: 1_700_000_000_000,
      last_hlc_key: "1",
      deleted: false,
    },
    {
      group_id: "grp-1",
      member_id: "owner",
      member_kind: "human",
      bot_host_node_id: null,
      muted: false,
      joined_at_ms: 1_700_000_000_000,
      last_hlc_key: "1",
      deleted: false,
    },
  ],
};

describe("Item 76-B: OrcaSidebar unified Bots + groups + nested custom folders", () => {
  it("merges groups directly into Bots with zero standalone 群聊 section and supports nested folders + collapse/expand + cycle safety", () => {
    const onOpenGroup = vi.fn();
    const onCreateBot = vi.fn();
    const onCreateGroup = vi.fn();
    const onCreateBotFolder = vi.fn();
    const onToggleBotFolder = vi.fn();
    const onBotFolderContextMenu = vi.fn();
    const onGroupContextMenu = vi.fn();

    const prefs: OrcaSidebarPreferences = {
      botsExpanded: true,
      botFolders: [
        { id: "f-root", name: "核心研发", collapsed: false, parentFolderId: null },
        { id: "f-sub", name: "子团队", collapsed: false, parentFolderId: "f-root" },
      ],
      botFolderMap: {
        "group:grp-1": "f-sub",
      },
    };

    const { container } = render(
      <OrcaSidebar
        bots={[botAlpha]}
        groups={[groupOss]}
        projects={[]}
        mounts={[]}
        threads={[]}
        terminals={[]}
        onlineDevices={[{ id: "local", name: "MacBook-Pro", online: true }]}
        localNodeId="local"
        selectedId=""
        busy={false}
        shortcutLabel="⌘K"
        preferences={prefs}
        onOpenCommandPalette={vi.fn()}
        onNewChat={vi.fn()}
        onOpenBot={vi.fn()}
        onCreateBot={onCreateBot}
        onOpenGroup={onOpenGroup}
        onCreateGroup={onCreateGroup}
        onCreateBotFolder={onCreateBotFolder}
        onToggleBotFolderCollapsed={onToggleBotFolder}
        onBotFolderContextMenu={onBotFolderContextMenu}
        onGroupContextMenu={onGroupContextMenu}
        onSelectThread={vi.fn()}
        onSelectTerminal={vi.fn()}
        onCloseTerminal={vi.fn()}
        onOpenDeviceTerminal={vi.fn()}
      />,
    );

    // Zero standalone 群聊 section
    expect(screen.queryByRole("region", { name: "群聊列表" })).toBeNull();
    expect(container.textContent).not.toMatch(EMOJI_RE);

    const botsRegion = screen.getByRole("region", { name: "Bots 列表" });
    // Top-level Bot and nested folder + nested group all live inside Bots region
    expect(within(botsRegion).getByText("Hitch负责人")).toBeTruthy();
    expect(within(botsRegion).getByText("核心研发")).toBeTruthy();
    expect(within(botsRegion).getByText("子团队")).toBeTruthy();
    expect(within(botsRegion).getByText("开源项目群")).toBeTruthy();

    // Clicking group opens it
    fireEvent.click(within(botsRegion).getByRole("button", { name: /开源项目群/ }));
    expect(onOpenGroup).toHaveBeenCalledWith("grp-1");

    // Clicking folder toggles collapse callback
    fireEvent.click(within(botsRegion).getByRole("button", { name: /折叠文件夹 核心研发/ }));
    expect(onToggleBotFolder).toHaveBeenCalledWith("f-root");

    // Right-click folder & group invoke dedicated context menus
    fireEvent.contextMenu(within(botsRegion).getByRole("button", { name: /折叠文件夹 核心研发/ }));
    expect(onBotFolderContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({ id: "f-root", name: "核心研发" }),
      expect.anything(),
    );
    fireEvent.contextMenu(within(botsRegion).getByRole("button", { name: /开源项目群/ }));
    expect(onGroupContextMenu).toHaveBeenCalledWith(groupOss, expect.anything());

    // Clicking '+' button in Bots header opens add menu with 新建 Bot / 新建群聊 / 新建文件夹
    fireEvent.click(within(botsRegion).getByRole("button", { name: "新建 Bot、群聊或文件夹" }));
    const addMenu = screen.getByRole("menu");
    expect(within(addMenu).getByRole("menuitem", { name: "新建 Bot" })).toBeTruthy();
    expect(within(addMenu).getByRole("menuitem", { name: "新建群聊" })).toBeTruthy();
    fireEvent.click(within(addMenu).getByRole("menuitem", { name: "新建文件夹" }));
    expect(onCreateBotFolder).toHaveBeenCalledOnce();
  });

  it("sanitizes malformed botFolders / cyclic parentFolderId / invalid botFolderMap safely", () => {
    const clean = sanitizeOrcaSidebarPreferences({
      botsExpanded: true,
      botFolders: [
        { id: "a", name: "A", parentFolderId: "b", collapsed: false },
        { id: "b", name: "B", parentFolderId: "a", collapsed: "bad" },
        { id: "c", name: "C", parentFolderId: "missing" },
        { id: "", name: "EmptyId" },
        { id: "__proto__", name: "Evil" },
        "not-an-object",
      ],
      botFolderMap: {
        "bot:1": "a",
        "group:2": "missing",
        invalidKey: "a",
        __proto__: "a",
      },
    });

    expect(clean.botFolders?.map(f => f.id)).toEqual(["a", "b", "c"]);
    // Cycle a <-> b broken cleanly so neither references a cycle, missing parent cleared
    const byId = new Map(clean.botFolders?.map(f => [f.id, f]));
    expect(byId.get("c")?.parentFolderId).toBeNull();
    // Walking parent chain from every folder must terminate without loop
    for (const f of clean.botFolders ?? []) {
      const seen = new Set<string>([f.id]);
      let cur = f.parentFolderId ?? null;
      while (cur) {
        expect(seen.has(cur)).toBe(false);
        seen.add(cur);
        cur = byId.get(cur)?.parentFolderId ?? null;
      }
    }
    expect(clean.botFolderMap).toEqual({ "bot:1": "a" });
  });
});

describe("Item 76-B: Minimalist Orca Composer & unified ModelPickerPopover", () => {
  it("renders zero native <select>, zero emojis, switches engines, searches across engines, refreshes capabilities, adjusts reasoning slider, and uses custom node/permission popovers", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onNodeChange = vi.fn();
    const onPermissionModeChange = vi.fn();
    const onRefreshCapabilities = vi.fn();

    const { container } = render(
      <Composer
        nodes={[
          { id: "local", name: "MacBook-Pro" },
          { id: "remote-1", name: "100.114.158.30" },
        ]}
        snapshot={snapshot}
        capabilities={richCapabilities}
        busy={false}
        text="实现新功能"
        onTextChange={vi.fn()}
        onNodeChange={onNodeChange}
        onPermissionModeChange={onPermissionModeChange}
        onRefreshCapabilities={onRefreshCapabilities}
        workspacePath="/repos/hitch"
        workspaceDirectories={[{ cwd: "/repos/hitch", label: "Hitch" }]}
        onWorkspacePathChange={vi.fn()}
        onOpenTerminal={vi.fn()}
        onSend={onSend}
      />,
    );

    // Strictly ZERO native <select> elements and ZERO emojis
    expect(container.querySelectorAll("select")).toHaveLength(0);
    expect(container.textContent).not.toMatch(EMOJI_RE);

    // Open unified Orca model picker popover
    const modelTrigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(modelTrigger.textContent).toContain("gpt-5.4");
    expect(modelTrigger.textContent).toContain("高");
    fireEvent.click(modelTrigger);

    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    expect(dialog.textContent).not.toMatch(EMOJI_RE);
    // Naming redline: never show 内置 / 系统 / 原生
    expect(dialog.textContent).not.toMatch(/内置|系统|原生/);

    // Click refresh button -> calls onRefreshCapabilities
    fireEvent.click(within(dialog).getByRole("button", { name: "刷新模型列表" }));
    expect(onRefreshCapabilities).toHaveBeenCalledOnce();

    // Switch left rail engine icon to Antigravity -> shows Antigravity models
    fireEvent.click(within(dialog).getByRole("tab", { name: "Antigravity" }));
    expect(within(dialog).getByRole("option", { name: /gemini-neon/ })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /gemini-carbon/ })).toBeTruthy();

    // Search across all engines
    const searchInput = within(dialog).getByRole("textbox", { name: "搜索所有模型和智能体" });
    fireEvent.change(searchInput, { target: { value: "5.4-mini" } });
    expect(within(dialog).getByRole("option", { name: /gpt-5\.4-mini/ })).toBeTruthy();

    // Clear search, select gemini-carbon, and update reasoning effort via slider
    fireEvent.change(searchInput, { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Antigravity" }));
    fireEvent.click(within(dialog).getByRole("option", { name: /gemini-carbon/ }));

    // Reopen to adjust reasoning slider to 超高 (xhigh)
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog2 = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog2).getByRole("button", { name: "推理强度：超高" }));
    fireEvent.keyDown(window, { key: "Escape" });

    // Trigger text reflects updated model and effort
    const updatedTrigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(updatedTrigger.textContent).toContain("gemini-carbon");
    expect(updatedTrigger.textContent).toContain("超高");

    // Permission popover via shield button
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    const permMenu = screen.getByRole("menu", { name: "权限模式" });
    fireEvent.click(within(permMenu).getByRole("menuitemradio", { name: /自动放行/ }));
    expect(onPermissionModeChange).toHaveBeenCalledWith("auto", 1);

    // Custom node selector popover in context bar below composer
    fireEvent.click(screen.getByRole("button", { name: /目标设备/ }));
    const nodeMenu = screen.getByRole("menu", { name: "选择运行设备" });
    fireEvent.click(within(nodeMenu).getByRole("menuitemradio", { name: /100\.114\.158\.30/ }));
    expect(onNodeChange).toHaveBeenCalledWith("remote-1");

    // Submit sends chosen adapter, model, effort, and permission mode
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "实现新功能",
        adapter: { slot: "antigravity" },
        model: "gemini-carbon",
        effort: "xhigh",
        permission_mode: "auto",
      }),
    );
  });

  it("reparents nested folders safely on delete, blocks cyclic folder moves, and handles 76-A rich model metadata + empty effort hiding", () => {
    const folders = [
      { id: "root", name: "总控", parentFolderId: null },
      { id: "mid", name: "研发", parentFolderId: "root" },
      { id: "leaf", name: "前端", parentFolderId: "mid" },
    ];
    expect(canMoveBotFolderToParent(folders, "root", "root")).toBe(false);
    expect(canMoveBotFolderToParent(folders, "root", "leaf")).toBe(false);
    expect(canMoveBotFolderToParent(folders, "leaf", "root")).toBe(true);

    const afterDeleteMid = deleteBotFolderReparenting(
      {
        botFolders: folders,
        botFolderMap: {
          "bot:b1": "mid",
          "group:g1": "mid",
          "bot:b2": "leaf",
        },
      },
      "mid",
    );
    expect(afterDeleteMid.botFolders?.map(f => [f.id, f.parentFolderId])).toEqual([
      ["root", null],
      ["leaf", "root"],
    ]);
    expect(afterDeleteMid.botFolderMap).toEqual({
      "bot:b1": "root",
      "group:g1": "root",
      "bot:b2": "leaf",
    });

    // 76-A rich model entry with display_name, context_window, and reasoning_efforts: [] hides slider gracefully
    const futureCapabilities = [
      {
        adapter_slot: "codex",
        capability_source_version: "2",
        models: ["codex-lite"],
        model_entries: [
          {
            id: "codex-lite",
            display_name: "Codex Lite",
            context_window: 200_000,
            reasoning_efforts: [],
          },
        ],
        modes: [],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 1,
      },
    ] as unknown as CachedAgentCapability[];

    const snapNoDefault: NodeSettingsSnapshot = {
      ...snapshot,
      agent_configs: [
        { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true, default_model: "codex-lite", default_effort: null },
      ],
    };

    render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapNoDefault}
        capabilities={futureCapabilities}
        busy={false}
        text=""
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );

    const trigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(trigger.textContent).toContain("Codex Lite");
    fireEvent.click(trigger);
    const dlg = screen.getByRole("dialog", { name: "选择模型与智能体" });
    expect(within(dlg).getByText("Codex Lite")).toBeTruthy();
    expect(within(dlg).getByText(/200K/)).toBeTruthy();
    // Slider hides gracefully when reasoning_efforts is []
    expect(within(dlg).queryByRole("slider", { name: "推理强度" })).toBeNull();
  });
});

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BotRecord,
  NodeSettingsSnapshot,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadSummary,
  UiSurfacePreferences,
} from "@hitch/protocol";
import {
  BotStudioPanel,
  ContextMenu,
  OrcaSidebar,
  Settings,
  shouldIgnoreContextMenuEvent,
  TAB_COLOR_SWATCHES,
  Workbench,
  type ContextMenuEntry,
  type OrcaSidebarPreferences,
} from "../src";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const sampleBot: BotRecord = {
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

const sampleProject: ProjectSummary = {
  project_id: "proj-1",
  name: "poke-friends-mmo",
  conventions_path: null,
  max_auto_cycles: 3,
  verify_commands: [],
  mount_count: 1,
  active_issue_count: 0,
  last_hlc_key: "1",
};

const sampleMount: ProjectMount = {
  mount_id: "m-1",
  project_id: "proj-1",
  node_id: "remote-1",
  local_path: "/repos/poke-friends-mmo",
  role: "primary-dev",
  strategy_kind: "git_worktree",
  worktree_include: [],
  setup_commands: [],
  verify_commands: [],
  deleted: false,
  last_hlc_key: "1",
};

const homeThread: ThreadSummary = {
  thread_id: "t-home",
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

const projectThread: ThreadSummary = {
  thread_id: "t-proj",
  origin_node_id: "remote-1",
  trace_id: "tr-2",
  thread_kind: "direct",
  project_id: "proj-1",
  issue_id: null,
  bot_id: null,
  adapter: { slot: "antigravity" },
  workspace_path: "/repos/poke-friends-mmo",
  last_seq: 2,
  status: "running",
  created_at_ms: 1_700_000_000_000,
  updated_at_ms: 1_700_000_050_000,
};

const runningPty: PtySessionSummary = {
  pty_id: "pty-1",
  title: "zsh",
  origin_node_id: "local",
  cwd: "/repos/poke-friends-mmo",
  project_id: "proj-1",
  mount_id: "m-1",
  running: true,
  exit_code: null,
  cols: 100,
  rows: 30,
  current_byte_offset: 0,
  session_kind: { kind: "plain_shell", shell_override: null },
};

describe("Orca ContextMenu component", () => {
  it("renders items, disabled/danger states, cascading submenu, color swatches, keyboard nav, and Escape close", () => {
    const onClose = vi.fn();
    const onCopyId = vi.fn();
    const onColor = vi.fn();
    const onDelete = vi.fn();

    const items: ContextMenuEntry[] = [
      { type: "item", id: "disabled", label: "停止运行", disabled: true, onSelect: vi.fn() },
      { type: "item", id: "danger", label: "关闭", shortcut: "⌘W", danger: true, onSelect: onDelete },
      { type: "separator" },
      {
        type: "item",
        id: "copy",
        label: "复制",
        submenu: [
          { type: "item", id: "copy-id", label: "复制会话 ID", onSelect: onCopyId },
        ],
      },
      {
        type: "swatches",
        id: "tab-color",
        label: "标签颜色",
        selectedId: "blue",
        options: TAB_COLOR_SWATCHES,
        onSelect: onColor,
      },
    ];

    render(<ContextMenu open x={120} y={140} items={items} onClose={onClose} />);

    const menu = screen.getByRole("menu");
    const disabledItem = within(menu).getByRole("menuitem", { name: "停止运行" });
    expect(disabledItem.getAttribute("aria-disabled")).toBe("true");

    const dangerItem = within(menu).getByRole("menuitem", { name: /关闭/ });
    expect(dangerItem.className).toContain("is-danger");

    // Hover submenu parent -> reveals submenu item
    const copyItem = within(menu).getByRole("menuitem", { name: /复制/ });
    fireEvent.mouseEnter(copyItem);
    const copyIdItem = screen.getByRole("menuitem", { name: "复制会话 ID" });
    fireEvent.click(copyIdItem);
    expect(onCopyId).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();

    // Swatch click
    fireEvent.click(screen.getByRole("button", { name: "紫色" }));
    expect(onColor).toHaveBeenCalledWith("purple");

    // Escape closes menu
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);
  });

  it("ignores native text inputs and textareas", () => {
    const input = document.createElement("input");
    const textarea = document.createElement("textarea");
    const div = document.createElement("div");
    expect(shouldIgnoreContextMenuEvent(input)).toBe(true);
    expect(shouldIgnoreContextMenuEvent(textarea)).toBe(true);
    expect(shouldIgnoreContextMenuEvent(div)).toBe(false);
  });
});

describe("OrcaSidebar 3-layer hierarchy & terminal quick close", () => {
  it("renders Bots strip (collapsed & expanded) -> Projects groups -> nested Sessions -> running Terminals with inline close and context menu", () => {
    const onCloseTerminal = vi.fn();
    const onTerminalContextMenu = vi.fn();
    const onSelectThread = vi.fn();
    const onOpenBot = vi.fn();

    render(
      <OrcaSidebar
        bots={[sampleBot]}
        projects={[sampleProject]}
        mounts={[sampleMount]}
        threads={[
          { thread: homeThread, title: "My Workspace", status: "idle" },
          { thread: projectThread, title: "main", status: "running" },
        ]}
        terminals={[runningPty]}
        onlineDevices={[{ id: "local", name: "MacBook", online: true }, { id: "remote-1", name: "aly-dev", online: true }]}
        localNodeId="local"
        selectedId="t-proj"
        busy={false}
        shortcutLabel="⌘K"
        onOpenCommandPalette={vi.fn()}
        onNewChat={vi.fn()}
        onOpenBot={onOpenBot}
        onCreateBot={vi.fn()}
        onSelectThread={onSelectThread}
        onSelectTerminal={vi.fn()}
        onCloseTerminal={onCloseTerminal}
        onOpenDeviceTerminal={vi.fn()}
        onTerminalContextMenu={onTerminalContextMenu}
      />,
    );

    // Layer 1: Bots collapsed avatar strip -> expand -> vertical list with status
    const botsSection = screen.getByRole("region", { name: "Bots 列表" });
    expect(botsSection.getAttribute("data-bots-expanded")).toBe("false");
    fireEvent.click(within(botsSection).getByRole("button", { name: "展开 Bots" }));
    expect(botsSection.getAttribute("data-bots-expanded")).toBe("true");
    expect(within(botsSection).getByText("Hitch负责人")).toBeTruthy();
    expect(within(botsSection).getByText("工作中")).toBeTruthy();

    // Layer 2 & 3: Projects (Home + poke-friends-mmo) with nested sessions & remote node badge
    const homeGroup = screen.getByRole("region", { name: "项目 Home" });
    expect(within(homeGroup).getByRole("button", { name: "My Workspace" })).toBeTruthy();
    const mmoGroup = screen.getByRole("region", { name: "项目 poke-friends-mmo" });
    expect(within(mmoGroup).getByRole("button", { name: "main" })).toBeTruthy();
    expect(within(mmoGroup).getByText("aly-dev")).toBeTruthy();

    // Bottom running terminals: inline close button & context menu
    const termRow = screen.getByRole("button", { name: /^zsh\s*运行中$/ }).closest(".sidebar-terminal-row") as HTMLElement;
    fireEvent.contextMenu(termRow, { clientX: 80, clientY: 400 });
    expect(onTerminalContextMenu).toHaveBeenCalledWith(runningPty, expect.anything());

    fireEvent.click(within(termRow).getByRole("button", { name: "关闭终端 zsh" }));
    expect(onCloseTerminal).toHaveBeenCalledWith(runningPty);
  });

  it("P0-1: tolerates malformed OrcaSidebar preferences without crashing", () => {
    const corruptedPrefs = {
      botsExpanded: "yes",
      pinnedBotIds: { bad: true },
      unreadBotIds: null,
      mutedBotIds: 123,
      pinnedThreadIds: [1, null, "t-home"],
      unreadThreadIds: {},
      collapsedProjectIds: { a: 1 },
      hiddenProjectIds: false,
      pinnedTerminalIds: "pty-1",
      terminalCustomTitles: { "pty-1": 42 },
      terminalColors: ["blue"],
    } as unknown as OrcaSidebarPreferences;

    render(
      <OrcaSidebar
        bots={[sampleBot]}
        projects={[sampleProject]}
        mounts={[sampleMount]}
        threads={[{ thread: homeThread, title: "My Workspace", status: "idle" }]}
        terminals={[runningPty]}
        onlineDevices={[{ id: "local", name: "MacBook", online: true }]}
        localNodeId="local"
        selectedId=""
        busy={false}
        shortcutLabel="⌘K"
        preferences={corruptedPrefs}
        onOpenCommandPalette={vi.fn()}
        onNewChat={vi.fn()}
        onOpenBot={vi.fn()}
        onCreateBot={vi.fn()}
        onSelectThread={vi.fn()}
        onSelectTerminal={vi.fn()}
        onCloseTerminal={vi.fn()}
        onOpenDeviceTerminal={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "Bots 列表" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^zsh\s*运行中$/ })).toBeTruthy();
  });
});

describe("Item 75-B review regressions in ui-core", () => {
  it("P0-3: BotStudioPanel resets delete confirmation and edit state when initialBotId switches to another bot", async () => {
    const botA: BotRecord = { ...sampleBot, bot_id: "bot-a", name: "Alpha Bot" };
    const botB: BotRecord = { ...sampleBot, bot_id: "bot-b", name: "Beta Bot" };
    const onBotDelete = vi.fn().mockResolvedValue(true);
    let failDelete!: (reason: Error) => void;
    const removal = new Promise<void>((_, reject) => { failDelete = reject; });

    const baseProps = {
      bots: [botA, botB],
      nodes: [{ id: "local", name: "MacBook", online: true }],
      profiles: [],
      projects: [sampleProject],
      takeovers: [],
      busy: false,
      onBotUpsert: vi.fn().mockResolvedValue(undefined),
      onBotDelete,
      onBindingList: vi.fn().mockImplementation(async (id: string) => [{
        bot_id: id, binding_id: id, node_id: "local", local_path: "/" + id,
      }]),
      onBindingDelete: vi.fn(() => removal),
      onBotWake: vi.fn().mockResolvedValue(true),
      onBotSleep: vi.fn().mockResolvedValue(true),
      onMindGet: vi.fn().mockResolvedValue(undefined),
      onMindPut: vi.fn().mockResolvedValue(undefined),
      onTakeoverBind: vi.fn().mockResolvedValue(true),
      onTakeoverUnbind: vi.fn().mockResolvedValue(true),
    };

    const view = render(<BotStudioPanel {...baseProps} initialBotId="bot-a" />);

    fireEvent.click(await screen.findByRole("button", { name: "移除绑定 /bot-a" }));
    // Enter delete confirmation + editing on Bot A
    fireEvent.click(screen.getByRole("button", { name: "编辑 Bot" }));
    expect(screen.getByText("编辑常驻 Bot")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    expect(screen.getByRole("button", { name: "确认删除" })).toBeTruthy();

    // Switch externally from sidebar to Bot B
    view.rerender(<BotStudioPanel {...baseProps} initialBotId="bot-b" />);

    expect(screen.queryByRole("button", { name: "确认删除" })).toBeNull();
    expect(screen.queryByText("编辑常驻 Bot")).toBeNull();
    expect(screen.getByRole("button", { name: "删除" })).toBeTruthy();
    expect(onBotDelete).not.toHaveBeenCalled();
    const removeB = await screen.findByRole("button", { name: "移除绑定 /bot-b" });
    expect(removeB.hasAttribute("disabled")).toBe(false);
    await act(async () => failDelete(new Error("A removal failed")));
    expect(screen.queryByText("A removal failed")).toBeNull();
    expect(screen.getByText("/bot-b")).toBeTruthy();
  });

  it("P1-4: ContextMenu moves focus into submenu on ArrowRight, closes on Ctrl+comma, and stays interactive inside compact Sheet", () => {
    const onClose = vi.fn();
    const onSubAction = vi.fn();
    const items: ContextMenuEntry[] = [
      {
        type: "item",
        id: "copy",
        label: "复制",
        submenu: [
          { type: "item", id: "copy-id", label: "复制会话 ID", onSelect: onSubAction },
          { type: "item", id: "copy-title", label: "复制标题", onSelect: vi.fn() },
        ],
      },
    ];

    render(<ContextMenu open x={80} y={80} items={items} onClose={onClose} />);
    const menu = screen.getByRole("menu", { name: "上下文菜单" });

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    fireEvent.keyDown(menu, { key: "ArrowRight" });

    const subItem = screen.getByRole("menuitem", { name: "复制会话 ID" });
    expect(document.activeElement).toBe(subItem);

    // Pressing Ctrl+, closes open context menu
    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(onClose).toHaveBeenCalled();
    cleanup();

    // Compact Workbench Sheet: ContextMenu should portal inside open dialog (avoiding body pointer-events:none block)
    // and clicking project '+' button must collapse the narrow-screen drawer
    vi.stubGlobal("matchMedia", (query: string) =>
      Object.assign(new EventTarget(), {
        matches: query.includes("1000px"),
        addListener: vi.fn(),
        removeListener: vi.fn(),
      }),
    );

    const onSidebarCollapsedChange = vi.fn();
    const onNewChat = vi.fn();
    const onMenuAction = vi.fn();

    render(
      <>
        <Workbench
          rail={<div />}
          topbar={<div />}
          inspector={<div />}
          inspectorOpen={false}
          onInspectorChange={vi.fn()}
          sidebarCollapsed={false}
          onSidebarCollapsedChange={onSidebarCollapsedChange}
          sidebar={
            <OrcaSidebar
              bots={[]}
              projects={[sampleProject]}
              mounts={[sampleMount]}
              threads={[]}
              terminals={[]}
              onlineDevices={[]}
              localNodeId="local"
              selectedId=""
              busy={false}
              shortcutLabel="Ctrl+K"
              onOpenCommandPalette={vi.fn()}
              onNewChat={onNewChat}
              onOpenBot={vi.fn()}
              onCreateBot={vi.fn()}
              onSelectThread={vi.fn()}
              onSelectTerminal={vi.fn()}
              onCloseTerminal={vi.fn()}
              onOpenDeviceTerminal={vi.fn()}
            />
          }
        >
          <div>main</div>
        </Workbench>
        <ContextMenu
          open
          x={40}
          y={40}
          items={[{ type: "item", id: "sheet-action", label: "抽屉内菜单项", onSelect: onMenuAction }]}
          onClose={vi.fn()}
        />
      </>,
    );

    const openDialog = screen.getByRole("dialog");
    const sheetMenu = screen.getByRole("menu", { name: "上下文菜单" });
    expect(openDialog.contains(sheetMenu)).toBe(true);
    fireEvent.click(within(sheetMenu).getByRole("menuitem", { name: "抽屉内菜单项" }));
    expect(onMenuAction).toHaveBeenCalledOnce();

    // Clicking project '+' button inside compact Sheet closes drawer
    fireEvent.click(screen.getByRole("button", { name: "在 poke-friends-mmo 新建对话" }));
    expect(onNewChat).toHaveBeenCalledOnce();
    expect(onSidebarCollapsedChange).toHaveBeenCalledWith(true);

    vi.unstubAllGlobals();
  });

  it("P1-7: Settings recommended Nerd Font preset includes CJK fallback stack", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const snapshot: NodeSettingsSnapshot = {
      node_id: "local",
      display_name: "MacBook",
      os_arch: "darwin-aarch64",
      daemon_version: "2.0.0",
      config_revision: 1,
      worktree_root: "/tmp",
      enable_os_sandbox: false,
      auto_allow_command_prefixes: [],
      today_api_spent_usd: 0,
      daily_api_cap_usd: 10,
      builtin_pi_providers: [],
      agent_configs: [],
      agent_probes: [],
    };
    const prefs: UiSurfacePreferences = {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    };

    const view = render(
      <Settings
        snapshot={snapshot}
        localNodeId="local"
        section="appearance"
        prefs={prefs}
        onSavePrefs={vi.fn()}
        onPatch={vi.fn()}
        onSave={vi.fn()}
        onProbe={vi.fn()}
        onRefresh={vi.fn()}
        busy={false}
      />,
    );

    const options = Array.from(view.container.querySelectorAll("#hitch-terminal-font-presets option"));
    const recommended = options.find(opt => opt.textContent?.includes("推荐"));
    expect(recommended).toBeTruthy();
    const val = recommended!.getAttribute("value") ?? "";
    expect(val).toContain("PingFang SC");
    expect(val).toContain("Microsoft YaHei Mono");
    expect(val.endsWith("monospace")).toBe(true);
    vi.unstubAllGlobals();
  });
});

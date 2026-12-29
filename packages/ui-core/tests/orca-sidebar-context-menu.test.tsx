import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  NodeSettingsSnapshot,
  ProjectMount,
  ProjectSummary,
  PtySessionSummary,
  ThreadSummary,
  UiSurfacePreferences,
} from "@hitch/protocol";
import {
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

describe("OrcaSidebar 2-layer hierarchy & terminal quick close", () => {
  it("renders Projects groups -> nested Sessions -> running Terminals with inline close and context menu, with zero Bots/groups/folders", () => {
    const onCloseTerminal = vi.fn();
    const onTerminalContextMenu = vi.fn();
    const onSelectThread = vi.fn();

    render(
      <OrcaSidebar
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
        onSelectThread={onSelectThread}
        onSelectTerminal={vi.fn()}
        onCloseTerminal={onCloseTerminal}
        onOpenDeviceTerminal={vi.fn()}
        onTerminalContextMenu={onTerminalContextMenu}
      />,
    );

    // No Bots / Group Chat / Bot Folder UI remains in slimmed sidebar
    expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
    expect(screen.queryByRole("region", { name: "群聊列表" })).toBeNull();

    // Projects (Home + poke-friends-mmo) with nested sessions & remote node badge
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
        onSelectThread={vi.fn()}
        onSelectTerminal={vi.fn()}
        onCloseTerminal={vi.fn()}
        onOpenDeviceTerminal={vi.fn()}
      />,
    );

    expect(screen.getByRole("region", { name: "项目 Home" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^zsh\s*运行中$/ })).toBeTruthy();
  });
});

describe("Item 75-B review regressions in ui-core", () => {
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

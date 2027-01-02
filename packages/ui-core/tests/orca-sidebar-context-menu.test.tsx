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
  origin_node_id: "remote-1",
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
  it("keeps keyboard selection through fresh items and resets it at a new anchor", () => {
    const action = vi.fn();
    const menu = (version: number, x = 10) => (
      <ContextMenu open x={x} y={20} onClose={vi.fn()} items={[
        { type: "heading", label: "对话型（ACP）" },
        { type: "item", id: "chat", label: "新建对话" },
        { type: "item", id: "shell", label: "新建终端", onSelect: () => action(version) },
      ]} />
    );
    const view = render(menu(1));
    const root = screen.getByRole("menu");
    fireEvent.keyDown(root, { key: "ArrowDown" });
    view.rerender(menu(2));
    fireEvent.keyDown(root, { key: "ArrowDown" });
    view.rerender(menu(3));
    fireEvent.keyDown(root, { key: "Enter" });
    expect(action).toHaveBeenCalledWith(3);
    view.rerender(menu(4, 80));
    expect(root.querySelector(".is-active")).toBeNull();
  });

  it("keeps submenu keyboard focus and the latest action across streamed rerenders", () => {
    const action = vi.fn();
    const menu = (version: number) => <ContextMenu open x={10} y={20} onClose={vi.fn()} items={[
      ...(version > 2 ? [{ type: "heading" as const, label: "操作" }] : []),
      { type: "item", id: "copy", label: "复制", submenu: [
        ...(version > 2 ? [{ type: "item" as const, id: "link", label: "复制链接" }] : []),
        { type: "item", id: "id", label: "复制 ID" },
        { type: "item", id: "title", label: "复制标题", onSelect: () => action(version) },
      ] },
    ]} />;
    const view = render(menu(1));
    const root = screen.getByRole("menu");
    fireEvent.keyDown(root, { key: "ArrowDown" });
    fireEvent.keyDown(root, { key: "ArrowRight" });
    fireEvent.keyDown(screen.getByRole("menu", { name: "子菜单" }), { key: "ArrowDown" });
    const item = screen.getByRole("menuitem", { name: "复制标题" });
    expect(document.activeElement).toBe(item);
    view.rerender(menu(2));
    expect(document.activeElement).toBe(item);
    view.rerender(menu(3));
    expect(document.activeElement).toBe(item);
    fireEvent.keyDown(item, { key: "Enter" });
    expect(action).toHaveBeenCalledWith(3);
  });

  it("does not run a replacement command when the selected item disappears", () => {
    const action = vi.fn();
    const menu = (id: string) => <ContextMenu open x={0} y={0} onClose={vi.fn()}
      items={[{ type: "item", id, label: id, onSelect: action }]} />;
    const view = render(menu("Codex TUI"));
    const root = screen.getByRole("menu");
    fireEvent.keyDown(root, { key: "ArrowDown" });
    view.rerender(menu("Claude TUI"));
    fireEvent.keyDown(root, { key: "Enter" });
    expect(action).not.toHaveBeenCalled();
    expect(root.querySelector(".is-active")).toBeNull();
  });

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

describe("OrcaSidebar 2-layer hierarchy (Projects -> Workspaces)", () => {
  it("targets the right open or available session without selecting it and exposes exited cleanup", () => {
    const menu = vi.fn();
    const select = vi.fn();
    const remove = vi.fn();
    const exited = { ...runningPty, pty_id: "done", running: false, exit_code: 0, title: "bash" };
    render(<OrcaSidebar projects={[sampleProject]} mounts={[sampleMount]} onlineDevices={[]}
      threads={[{ thread: projectThread, title: "main", status: "running" }]} terminals={[runningPty, exited]}
      activeWorkspaceId="m-1" busy={false} shortcutLabel="⌘K" onSelectWorkspace={vi.fn()}
      onOpenCommandPalette={vi.fn()} onSelectSession={select} onSessionContextMenu={menu}
      onRemoveTerminal={remove} sessions={new Map([["m-1", [
        { id: "d", kind: "chat", label: "草稿", isDraft: true },
        { id: "pty/pty-1", kind: "terminal", label: "zsh" },
      ]]])} />);
    const button = (name: string) => screen.getByRole("button", { name });
    fireEvent.keyDown(button("切换到 草稿"), { key: "F10", shiftKey: true });
    for (const name of ["切换到 zsh", "打开会话 main", "打开会话 bash"]) fireEvent.contextMenu(button(name));
    expect(menu.mock.calls.map(([ws, item, open]) => [ws, item.id, open])).toEqual([
      ["m-1", "d", true], ["m-1", "pty/pty-1", true], ["m-1", "t-proj", false], ["m-1", "pty/done", false],
    ]);
    expect(button("打开会话 bash").textContent).toContain("已退出");
    fireEvent.click(button("彻底清除 bash"));
    expect(remove).toHaveBeenCalledWith("done", "remote-1");
    expect(select).not.toHaveBeenCalled();
  });

  it("keeps open sessions when the local device name matches and narrows title-only matches", () => {
    render(<OrcaSidebar
      projects={[sampleProject]} mounts={[{ ...sampleMount, node_id: "local" }]}
      threads={[]} terminals={[]} localNodeId="local"
      onlineDevices={[{ id: "local", name: "MacBook", online: true }]}
      activeWorkspaceId="m-1" busy={false} shortcutLabel="⌘K"
      sessions={new Map([["m-1", [
        { id: "chat", kind: "chat", label: "修复搜索" },
        { id: "pty/1", kind: "terminal", label: "zsh" },
      ]]])}
      onOpenCommandPalette={vi.fn()} onSelectWorkspace={vi.fn()}
    />);
    const search = screen.getByLabelText("筛选项目与工作区");
    fireEvent.change(search, { target: { value: "macbook" } });
    const group = within(screen.getByRole("group", { name: "poke-friends-mmo 下的会话" }));
    expect(group.getByRole("button", { name: "切换到 修复搜索" })).toBeTruthy();
    expect(group.getByRole("button", { name: "切换到 zsh" })).toBeTruthy();
    fireEvent.change(search, { target: { value: "搜索" } });
    expect(group.getByRole("button", { name: "切换到 修复搜索" })).toBeTruthy();
    expect(group.queryByRole("button", { name: "切换到 zsh" })).toBeNull();
  });

  it("renders Home entry, Projects groups -> Workspaces with remote node badge, active counts, and context menus, with zero flat thread/terminal clutter", () => {
    const onSelectWorkspace = vi.fn();
    const onCreateWorkspace = vi.fn();
    const onWorkspaceContextMenu = vi.fn();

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
        activeWorkspaceId="m-1"
        busy={false}
        shortcutLabel="⌘K"
        onOpenCommandPalette={vi.fn()}
        onNewProject={vi.fn()}
        onCreateWorkspace={onCreateWorkspace}
        onSelectWorkspace={onSelectWorkspace}
        onWorkspaceContextMenu={onWorkspaceContextMenu}
      />,
    );

    // No Bots / Group Chat / bottom terminal clutter
    expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
    expect(screen.queryByRole("region", { name: "群聊列表" })).toBeNull();
    expect(screen.queryByRole("region", { name: "终端会话" })).toBeNull();

    // Home entry + Project -> Workspace hierarchy
    expect(screen.getByRole("button", { name: /Home/ })).toBeTruthy();
    const mmoGroup = screen.getByRole("region", { name: "项目 poke-friends-mmo" });
    const wsBtn = within(mmoGroup).getByRole("button", { name: "工作区 poke-friends-mmo" });
    expect(wsBtn.getAttribute("aria-pressed")).toBe("true");
    expect(within(mmoGroup).getByText("aly-dev")).toBeTruthy();
    expect(within(mmoGroup).getByText("1 Agent · 1 终端")).toBeTruthy();

    fireEvent.click(wsBtn);
    expect(onSelectWorkspace).toHaveBeenCalledWith("m-1");

    const wsRow = wsBtn.closest(".orca-workspace-row") as HTMLElement;
    fireEvent.contextMenu(wsRow, { clientX: 80, clientY: 200 });
    expect(onWorkspaceContextMenu).toHaveBeenCalledWith(
      expect.objectContaining({ id: "m-1", name: "poke-friends-mmo" }),
      expect.anything(),
    );

    fireEvent.click(within(mmoGroup).getByRole("button", { name: "在 poke-friends-mmo 新建工作区" }));
    expect(onCreateWorkspace).toHaveBeenCalledWith(sampleProject);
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
        activeWorkspaceId="__home__"
        busy={false}
        shortcutLabel="⌘K"
        preferences={corruptedPrefs}
        onOpenCommandPalette={vi.fn()}
        onSelectWorkspace={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: /Home/ })).toBeTruthy();
    expect(screen.getByRole("region", { name: "项目 poke-friends-mmo" })).toBeTruthy();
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
    const onCreateWorkspace = vi.fn();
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
              activeWorkspaceId="__home__"
              busy={false}
              shortcutLabel="Ctrl+K"
              onOpenCommandPalette={vi.fn()}
              onCreateWorkspace={onCreateWorkspace}
              onSelectWorkspace={vi.fn()}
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
    fireEvent.click(screen.getByRole("button", { name: "在 poke-friends-mmo 新建工作区" }));
    expect(onCreateWorkspace).toHaveBeenCalledOnce();
    expect(onSidebarCollapsedChange).toHaveBeenCalledWith(true);

    vi.unstubAllGlobals();
  });

  it("P1-7: Settings recommended Nerd Font preset includes CJK fallback stack", () => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    const snapshot: NodeSettingsSnapshot = {
      external_skill_sync: { enabled: false, targets: ["shared"] },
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

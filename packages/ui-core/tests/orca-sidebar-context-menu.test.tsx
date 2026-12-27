import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotRecord, ProjectMount, ProjectSummary, PtySessionSummary, ThreadSummary } from "@hitch/protocol";
import {
  ContextMenu,
  OrcaSidebar,
  shouldIgnoreContextMenuEvent,
  TAB_COLOR_SWATCHES,
  type ContextMenuEntry,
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
});

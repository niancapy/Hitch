import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NodeSettingsSnapshot, ThreadEvent } from "@hitch/protocol";
import {
  Composer,
  CreateWorkspaceDialog,
  Timeline,
  WorkspaceEmptyState,
  WorkspaceTabBar,
} from "../src";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseSnapshot: NodeSettingsSnapshot = {
  node_id: "node-local",
  display_name: "MacBook Pro",
  os_arch: "darwin-aarch64",
  daemon_version: "2.0.0",
  config_revision: 1,
  worktree_root: "/tmp",
  enable_os_sandbox: false,
  auto_allow_command_prefixes: [],
  today_api_spent_usd: 0,
  daily_api_cap_usd: 10,
  builtin_pi_providers: [],
  agent_configs: [
    {
      adapter: { slot: "codex" },
      label: "Codex",
      enabled: true,
      binary_path: null,
      default_provider: null,
      default_model: "gpt-5",
      default_effort: "medium",
      args: [],
      extra_env: {},
      opens_as: "follow_default",
      tui_command: null,
      tui_extra_args: [],
    },
    {
      adapter: { slot: "builtin_pi" },
      label: "Builtin Pi",
      enabled: true,
      binary_path: null,
      default_provider: null,
      default_model: "claude-sonnet",
      default_effort: null,
      args: [],
      extra_env: {},
      opens_as: "follow_default",
      tui_command: null,
      tui_extra_args: [],
    },
  ],
  agent_probes: [],
};

describe("Item 83 W2-A ui-core components", () => {
  it("CreateWorkspaceDialog auto-fills label from directory path and stops overwriting after manual edit", async () => {
    const onSubmit = vi.fn();
    render(
      <CreateWorkspaceDialog
        open
        projectName="Hitch"
        localNodeId="node-local"
        onlineDevices={[
          { id: "node-local", name: "MacBook Pro", online: true },
          { id: "node-win", name: "WinDev", online: true },
        ]}
        candidates={[
          { nodeId: "node-win", path: "E:\\WorkSpace\\Hitch", label: "Hitch" },
        ]}
        onOpenChange={vi.fn()}
        onSubmit={onSubmit}
      />,
    );

    // Switch target device to WinDev and click candidate
    fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "node-win" } });
    fireEvent.click(screen.getByRole("button", { name: /E:\\WorkSpace\\Hitch/ }));

    const labelInput = screen.getByLabelText("工作区名称") as HTMLInputElement;
    expect(labelInput.value).toBe("Hitch");

    // Manual edit locks label against further path changes
    fireEvent.change(labelInput, { target: { value: "Win 主力工作区" } });
    fireEvent.change(screen.getByLabelText("工作区目录路径"), {
      target: { value: "E:\\WorkSpace\\Hitch-v2" },
    });
    expect(labelInput.value).toBe("Win 主力工作区");

    fireEvent.click(screen.getByRole("button", { name: "创建工作区" }));
    expect(onSubmit).toHaveBeenCalledWith({
      nodeId: "node-win",
      localPath: "E:\\WorkSpace\\Hitch-v2",
      label: "Win 主力工作区",
    });
  });

  it("WorkspaceTabBar supports middle-click close, '+' popover menu (new chat, engine chips, new terminal, recent threads) without verbose prefixes", () => {
    const onSelectTab = vi.fn();
    const onCloseTab = vi.fn();
    const onNewChat = vi.fn();
    const onNewTerminal = vi.fn();
    const onOpenRecentThread = vi.fn();

    render(
      <WorkspaceTabBar
        workspaceName="Hitch"
        tabs={[
          { id: "thr-1", kind: "chat", label: "修复工作区切换", adapterSlot: "codex", status: "running" },
          { id: "pty/p-1", kind: "terminal", label: "zsh", status: "running" },
        ]}
        activeTabId="thr-1"
        engines={[
          { slotKey: "codex", label: "Codex" },
          { slotKey: "builtin_pi", label: "Builtin Pi" },
        ]}
        recentThreads={[
          { threadId: "thr-old", title: "历史对话 A", adapterSlot: "builtin_pi", updatedAtMs: 1000 },
        ]}
        onSelectTab={onSelectTab}
        onCloseTab={onCloseTab}
        onNewChat={onNewChat}
        onNewTerminal={onNewTerminal}
        onOpenRecentThread={onOpenRecentThread}
      />,
    );

    // No verbose prefixes
    expect(screen.queryByText(/Chat Worker ·/)).toBeNull();
    expect(screen.queryByText(/Shell ·/)).toBeNull();

    // Middle-click closes tab
    const termTabBtn = screen.getByRole("button", { name: "zsh" });
    fireEvent(
      termTabBtn.closest(".ws-tab")!,
      new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }),
    );
    expect(onCloseTab).toHaveBeenCalledWith("pty/p-1");

    // '+' menu -> new Agent chat, engine chip, new terminal, recent thread
    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    const menu = screen.getByRole("menu", { name: "新建标签页菜单" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Builtin Pi/ }));
    expect(onNewChat).toHaveBeenCalledWith("builtin_pi");

    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /新建终端/ }));
    expect(onNewTerminal).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "新建标签页" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "历史对话 A" }));
    expect(onOpenRecentThread).toHaveBeenCalledWith("thr-old");
  });

  it("WorkspaceEmptyState renders workspace context, primary actions, and recent threads", () => {
    const onNewChat = vi.fn();
    const onNewTerminal = vi.fn();
    const onOpenRecentThread = vi.fn();

    render(
      <WorkspaceEmptyState
        workspaceName="Hitch 主仓库"
        deviceName="MacBook Pro"
        workspacePath="/Users/dev/Code/Hitch"
        recentThreads={[
          { threadId: "thr-9", title: "上周重构记录", adapterSlot: "codex", updatedAtMs: 1000 },
        ]}
        onNewChat={onNewChat}
        onNewTerminal={onNewTerminal}
        onOpenRecentThread={onOpenRecentThread}
      />,
    );

    expect(screen.getByText("Hitch 主仓库")).toBeTruthy();
    expect(screen.getByText("/Users/dev/Code/Hitch")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "新建 Agent 对话" }));
    expect(onNewChat).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "新建终端" }));
    expect(onNewTerminal).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "上周重构记录" }));
    expect(onOpenRecentThread).toHaveBeenCalledWith("thr-9");
  });

  it("keeps Home shortcuts accessible when engine setup gives way to the ready state", () => {
    const props = { workspaceName: "Home", isHome: true, onNewChat: vi.fn(), onNewTerminal: vi.fn() };
    const onEnableDetected = vi.fn();
    const { rerender } = render(
      <WorkspaceEmptyState
        {...props}
        onboarding={{ detectedLabels: ["Codex"], onEnableDetected, onOpenSettings: vi.fn() }}
      />,
    );
    const region = screen.getByRole("region", { name: "工作区 Home 空态" });
    const home = within(region);
    const guide = within(home.getByRole("region", { name: "引擎就绪引导" }));
    fireEvent.click(guide.getByRole("button", { name: "一键启用检测到的引擎" }));
    expect(onEnableDetected).toHaveBeenCalledOnce();

    rerender(<WorkspaceEmptyState {...props} />);
    expect(home.queryByRole("region", { name: "引擎就绪引导" })).toBeNull();
    expect(region.querySelector(".hitch-logo")?.getAttribute("aria-hidden")).toBe("true");
    fireEvent.click(home.getByRole("button", { name: "新建 Agent 对话" }));
    expect(props.onNewChat).toHaveBeenCalledOnce();
  });

  it("Composer hides node/dir switchers when workspaceLocked and displays read-only workspace context + 3-tier permission selector", () => {
    const onPermChange = vi.fn();
    render(
      <Composer
        nodes={[
          { id: "node-local", name: "MacBook Pro" },
          { id: "node-win", name: "WinDev" },
        ]}
        snapshot={baseSnapshot}
        busy={false}
        workspaceLocked
        workspaceLabel="Code/Hitch"
        workspacePath="/Users/dev/Code/Hitch"
        text=""
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onWorkspacePathChange={vi.fn()}
        onPermissionModeChange={onPermChange}
        onSend={async () => true}
      />,
    );

    // Interactive node/dir switchers hidden when locked
    expect(screen.queryByRole("button", { name: /目标设备：/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /选择工作目录/ })).toBeNull();
    // Read-only context bar visible
    expect(screen.getByText("MacBook Pro")).toBeTruthy();
    expect(screen.getByText("Code/Hitch")).toBeTruthy();

    // 3-tier permission selector works
    fireEvent.click(screen.getByRole("button", { name: /权限模式：请求批准/ }));
    expect(screen.getByRole("menuitemradio", { name: /请求批准/ })).toBeTruthy();
    expect(screen.getByRole("menuitemradio", { name: /帮我批准/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /完全访问/ }));
    expect(onPermChange).toHaveBeenCalledWith("full_access", 1);
  });

  it("Timeline renders Alma process capsule collapsed by default, marks live capsule, and expands on click", () => {
    const events: ThreadEvent[] = [
      {
        thread_id: "thr-1",
        seq: 1,
        turn_id: "turn-1",
        item_id: null,
        event_kind: "user_message",
        payload: { text: "帮我检查构建" },
        created_at_ms: 1_700_000_000_000,
      },
      {
        thread_id: "thr-1",
        seq: 2,
        turn_id: "turn-1",
        item_id: null,
        event_kind: "thought_delta",
        payload: { delta: "先查看 package.json" },
        created_at_ms: 1_700_000_001_000,
      },
      {
        thread_id: "thr-1",
        seq: 3,
        turn_id: "turn-1",
        item_id: null,
        event_kind: "tool_call",
        payload: { name: "read_file", path: "package.json" },
        created_at_ms: 1_700_000_002_000,
      },
    ];

    const view = render(<Timeline events={events} onRollback={vi.fn()} busy={false} />);
    const details = view.container.querySelector("details.activity-group") as HTMLDetailsElement;
    expect(details).toBeTruthy();
    expect(details.open).toBe(false);
    expect(details.classList.contains("is-live")).toBe(true);

    fireEvent.click(details.querySelector("summary")!);
    expect(details.open).toBe(true);
    expect(screen.getByText("先查看 package.json")).toBeTruthy();
  });
});

it("keeps the mode switch outside scrolling tabs in empty, single and split workspaces", () => {
  const onSwitchMode = vi.fn();
  const tabs = [
    { id: "draft", kind: "chat" as const, label: "草稿" },
    { id: "pty/a", kind: "terminal" as const, label: "zsh" },
  ];
  const bar = (count: number) => <WorkspaceTabBar
    workspaceName="Demo" tabs={tabs.slice(0, count)} activeTabId={tabs[count - 1]?.id ?? null}
    engines={[]} recentThreads={[]} onLayout={vi.fn()} onSwitchMode={onSwitchMode}
    onSelectTab={vi.fn()} onCloseTab={vi.fn()} onNewChat={vi.fn()} onNewTerminal={vi.fn()}
    onOpenRecentThread={vi.fn()} />;
  const { rerender } = render(bar(0));
  const nav = screen.getByRole("navigation", { name: "会话标签" });
  const group = screen.getByRole("group", { name: "会话模式切换" });
  expect(nav.nextElementSibling).toBe(group);
  const chat = within(group).getByRole("button", { name: "切换到对话视图" });
  const terminal = within(group).getByRole("button", { name: "切换到终端视图" });
  expect([chat, terminal].map(b => b.getAttribute("aria-pressed"))).toEqual(["false", "false"]);
  expect(terminal.title).toContain("终端");
  expect(chat.querySelector("svg")?.getAttribute("width")).toBe("12");
  rerender(bar(1));
  expect(chat.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(terminal);
  expect(onSwitchMode).toHaveBeenCalledWith("terminal");
  rerender(bar(2));
  expect([chat, terminal].map(b => b.getAttribute("aria-pressed"))).toEqual(["false", "true"]);
  expect(group.nextElementSibling?.contains(screen.getByLabelText("Split Right"))).toBe(true);
});

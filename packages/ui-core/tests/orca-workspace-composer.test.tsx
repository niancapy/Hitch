import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CachedAgentCapability,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
} from "@hitch/protocol";
import {
  Composer,
  WelcomeEmptyState,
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
  external_skill_sync: { enabled: false, targets: ["shared"] },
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

describe("Item 76-B: Minimalist Orca Composer & unified ModelPickerPopover", () => {
  it("keeps the welcome shortcuts compact and switches to engine setup while probing", () => {
    const onClick = vi.fn();
    const actions = [{ id: "chat", icon: "chat" as const, title: "开始对话", description: "发送第一条消息", onClick }];
    const { rerender } = render(<WelcomeEmptyState deviceName="Local" actions={actions} />);
    const welcome = screen.getByRole("region", { name: "开始工作" });
    expect(welcome.classList.contains("welcome-minimal")).toBe(true);
    const chat = within(welcome).getByRole("button", { name: "开始对话" });
    expect(chat.closest(".welcome-actions.is-compact")).not.toBeNull();
    expect(chat.title).toBe("发送第一条消息");
    fireEvent.click(chat);
    expect(onClick).toHaveBeenCalledOnce();

    const onboarding = { detectedLabels: [], onOpenSettings: vi.fn(), onRetryProbe: vi.fn() };
    rerender(<WelcomeEmptyState actions={[]} onboarding={{ ...onboarding, probing: true }} />);
    expect(welcome.classList.contains("welcome-minimal")).toBe(false);
    const setup = within(screen.getByRole("region", { name: "引擎就绪引导" }));
    expect(setup.queryByRole("button", { name: "重新探测" })).toBeNull();
    fireEvent.click(setup.getByRole("button", { name: "前往设备设置查看安装指引" }));
    expect(onboarding.onOpenSettings).toHaveBeenCalledOnce();
    rerender(<WelcomeEmptyState actions={[]} onboarding={onboarding} />);
    fireEvent.click(setup.getByRole("button", { name: "重新探测" }));
    expect(onboarding.onRetryProbe).toHaveBeenCalledOnce();
  });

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
    expect(modelTrigger.title).toBe("gpt-5.4 高");
    expect(modelTrigger.nextElementSibling).toBe(screen.getByRole("button", { name: "发送" }).parentElement);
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
    fireEvent.click(within(permMenu).getByRole("menuitemradio", { name: /帮我批准/ }));
    expect(onPermissionModeChange).toHaveBeenCalledWith("auto", 1);

    // Custom node selector popover in context bar below composer
    const context = screen.getByRole("group", { name: "运行上下文" });
    fireEvent.click(within(context).getByRole("button", { name: /目标设备/ }));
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

  it("handles 76-A rich model metadata + empty effort hiding", () => {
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

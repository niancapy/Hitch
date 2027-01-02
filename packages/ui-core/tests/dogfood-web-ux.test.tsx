import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CachedAgentCapability,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  PermissionRequest,
  ThreadEvent,
  UiSurfacePreferences,
} from "@hitch/protocol";
import {
  Composer,
  Settings,
  ThreadApprovalBar,
  Timeline,
  WelcomeEmptyState,
} from "../src";

const EMOJI_OR_SYMBOL_ICON_RE =
  /[\u{2300}-\u{23FF}\u{25A0}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const baseSlot: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  opens_as: "follow_default",
  default_provider: null,
  default_model: null,
  default_effort: null,
  args: [],
  extra_env: {},
  tui_command: null,
  tui_extra_args: [],
};

const sampleSnapshot: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "local",
  display_name: "Workstation",
  os_arch: "windows-x86_64",
  daemon_version: "2.0.0",
  config_revision: 3,
  worktree_root: "E:/worktrees",
  enable_os_sandbox: false,
  auto_allow_command_prefixes: [],
  today_api_spent_usd: 0,
  daily_api_cap_usd: 20,
  builtin_pi_providers: [],
  agent_configs: [
    baseSlot,
    { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: false },
    { ...baseSlot, adapter: { slot: "antigravity" }, label: "Antigravity", enabled: true },
    { ...baseSlot, adapter: { slot: "builtin_pi" }, label: "BuiltinPi", enabled: true },
    { ...baseSlot, adapter: { slot: "system_pi" }, label: "SystemPi", enabled: true },
  ],
  agent_probes: [
    {
      adapter: { slot: "codex" },
      enabled: true,
      binary_found: true,
      resolved_path: "C:/npm/codex.cmd",
      version: "0.180.0",
      auth_state: "ready",
      quota_state: { state: "healthy" },
      detail_note: null,
    },
    {
      adapter: { slot: "claude" },
      enabled: false,
      binary_found: false,
      resolved_path: null,
      version: null,
      auth_state: { missing_credentials: { hint: "Run claude auth login" } },
      quota_state: { state: "healthy" },
      detail_note: "Install Claude Code, then run claude auth login",
    },
    {
      adapter: { slot: "antigravity" },
      enabled: true,
      binary_found: true,
      resolved_path: "C:/bin/agy.cmd",
      version: "1.6.4",
      auth_state: "unknown",
      quota_state: { state: "healthy" },
      detail_note: "Sign-in not verified. Run agy to check your account",
    },
  ],
};

const samplePrefs: UiSurfacePreferences = {
  default_worker_surface: "chat",
  auto_open_project_shell: false,
  remember_last_launch_choice_per_project: true,
  terminal_font_family: "JetBrains Mono",
  terminal_font_size: 13,
  terminal_line_height: 1.4,
  terminal_copy_on_select: false,
};

function makeEvent(
  seq: number,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
  turn_id = "turn-1",
): ThreadEvent {
  return {
    thread_id: "t-1",
    turn_id,
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 100,
  };
}

describe("Item 69 Package 3 (dogfood-web-ux) ui-core contracts", () => {
  it("P1-2 & naming: removes BuiltinPi/SystemPi/内置托管/设备原生, localizes probe states and clarifies ACP path", () => {
    const { container } = render(
      <Settings
        snapshot={sampleSnapshot}
        localNodeId="local"
        section="models"
        prefs={samplePrefs}
        providers={{ node_id: "local", config_revision: 1, providers: [] }}
        onSavePrefs={vi.fn()}
        onPatch={vi.fn()}
        onSave={vi.fn()}
        onProbe={vi.fn()}
        onRefresh={vi.fn()}
        busy={false}
      />,
    );

    const text = container.textContent ?? "";
    expect(text).toContain("Hitch Agent");
    expect(text).toContain("Hitch Agent 模型供应商");
    expect(screen.getByRole("switch", { name: "Hitch Agent" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Pi" })).toBeTruthy();

    // Forbidden legacy / low-level source labels must be completely absent
    expect(text).not.toContain("BuiltinPi");
    expect(text).not.toContain("SystemPi");
    expect(text).not.toContain("内置");
    expect(text).not.toContain("设备原生");
    expect(EMOJI_OR_SYMBOL_ICON_RE.test(text)).toBe(false);

    // Localized probe statuses (no raw ready/unknown/healthy English words)
    expect(text).toContain("就绪");
    expect(text).toContain("待确认");
    expect(text).toContain("健康");
    expect(text).not.toMatch(/认证\s+(ready|unknown)/);
    expect(text).not.toMatch(/配额\s+healthy/);

    // Actionable repair command guidance rendered cleanly
    expect(text).toContain("claude auth login");
    expect(text).toContain("agy");

    // Distinct ACP adapter path explanation for Codex/Claude so users don't paste regular CLI
    expect(text).toContain("ACP 适配器路径");
  });

  it("P0-1: upgrades empty-engine Composer hint to clickable 前往启用引擎 button and renders Welcome onboarding", () => {
    const onOpenSettings = vi.fn();
    const onEnableDetected = vi.fn();
    const disabledSnapshot: NodeSettingsSnapshot = {
      ...sampleSnapshot,
      agent_configs: sampleSnapshot.agent_configs.map(slot => ({ ...slot, enabled: false })),
    };

    const { container } = render(
      <>
        <WelcomeEmptyState
          deviceName="Workstation"
          onboarding={{
            detectedLabels: ["Codex", "Pi"],
            onEnableDetected,
            onOpenSettings,
            busy: false,
          }}
          actions={[]}
        />
        <Composer
          nodes={[{ id: "local", name: "Workstation" }]}
          snapshot={disabledSnapshot}
          busy={false}
          text=""
          onTextChange={vi.fn()}
          onNodeChange={vi.fn()}
          onSend={vi.fn().mockResolvedValue(true)}
          onOpenSettings={onOpenSettings}
        />
      </>,
    );

    expect(EMOJI_OR_SYMBOL_ICON_RE.test(container.textContent ?? "")).toBe(false);
    const enableBtn = screen.getByRole("button", { name: /一键启用检测到的引擎/ });
    fireEvent.click(enableBtn);
    expect(onEnableDetected).toHaveBeenCalledTimes(1);

    const cta = screen.getByRole("button", { name: /前往启用引擎/ });
    fireEvent.click(cta);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("P0-4, P1-1, P1-7 & compact naming: syncs permissionMode, picks workspace directory, wires capabilities models, and allows effort change without forcing model", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const onWorkspacePathChange = vi.fn();
    const capabilities: CachedAgentCapability[] = [
      {
        adapter_slot: "codex",
        capability_source_version: "0.180.0",
        models: ["gpt-5.3-codex", "o3-pro"],
        modes: ["ask", "auto", "full_access"],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 1_700_000_000_000,
      },
    ];

    const { rerender } = render(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        capabilities={capabilities}
        permissionMode="full_access"
        workspacePath=""
        workspaceDirectories={[
          { cwd: "E:/WorkSpace/hitch", label: "Hitch" },
          { cwd: "E:/WorkSpace/demo" },
        ]}
        onWorkspacePathChange={onWorkspacePathChange}
        busy={false}
        text="Check git status"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    // Open unified Orca model picker: compact naming Hitch Agent & Pi (zero BuiltinPi/SystemPi)
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const picker = screen.getByRole("dialog", { name: "选择模型与智能体" });
    const engineLabels = within(picker).getAllByRole("tab").map(t => t.getAttribute("aria-label"));
    expect(engineLabels).toContain("Hitch Agent");
    expect(engineLabels).toContain("Pi");
    expect(engineLabels).not.toContain("BuiltinPi");
    expect(engineLabels).not.toContain("SystemPi");

    // Capability models wired into model list for non-builtin engine (codex)
    expect(within(picker).getByRole("option", { name: /gpt-5\.3-codex/ })).toBeTruthy();
    expect(within(picker).getByRole("option", { name: /o3-pro/ })).toBeTruthy();

    // Changing effort via slider works without requiring explicit model selection
    fireEvent.click(within(picker).getByRole("button", { name: "推理强度：高" }));
    fireEvent.keyDown(window, { key: "Escape" });

    // Permission mode reflects initial prop and syncs when prop changes
    const permBtn = screen.getByRole("button", { name: /权限模式/ });
    expect(permBtn.getAttribute("data-permission-mode")).toBe("full_access");
    rerender(
      <Composer
        nodes={[{ id: "local", name: "Workstation" }]}
        snapshot={sampleSnapshot}
        capabilities={capabilities}
        permissionMode="ask"
        workspacePath=""
        workspaceDirectories={[{ cwd: "E:/WorkSpace/hitch", label: "Hitch" }]}
        onWorkspacePathChange={onWorkspacePathChange}
        busy={false}
        text="Check git status"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("ask");

    // Quick workspace directory selection in context footer
    fireEvent.click(screen.getByRole("button", { name: /选择工作目录/ }));
    fireEvent.click(screen.getByRole("button", { name: /Hitch.*E:\/WorkSpace\/hitch/ }));
    expect(onWorkspacePathChange).toHaveBeenCalledWith("E:/WorkSpace/hitch");

    // Switch permission mode via custom popover and submit with empty model + non-empty effort
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Check git status",
        effort: "high",
        permission_mode: "auto",
      }),
    );
  });

  it("P1-4: Timeline shows rollback button strictly when turn_started has has_checkpoint === true", () => {
    const onRollback = vi.fn();
    render(
      <Timeline
        busy={false}
        onRollback={onRollback}
        events={[
          // Turn 1: has_checkpoint: true -> rollback button MUST show
          makeEvent(1, "turn_started", { has_checkpoint: true }, "turn-git"),
          makeEvent(2, "user_message", { text: "Edit in git repo" }, "turn-git"),
          makeEvent(3, "turn_completed", { final_text: "Edited" }, "turn-git"),
          // Turn 2: has_checkpoint: false -> NO rollback button
          makeEvent(4, "turn_started", { has_checkpoint: false }, "turn-nogit"),
          makeEvent(5, "user_message", { text: "No git repo" }, "turn-nogit"),
          makeEvent(6, "turn_completed", { final_text: "Done" }, "turn-nogit"),
          // Turn 3: legacy turn without has_checkpoint -> NO rollback button
          makeEvent(7, "turn_started", {}, "turn-legacy"),
          makeEvent(8, "user_message", { text: "Legacy turn" }, "turn-legacy"),
          makeEvent(9, "turn_completed", { final_text: "Old" }, "turn-legacy"),
        ]}
      />,
    );

    const rollbackBtns = screen.getAllByRole("button", { name: /回滚到此轮前/ });
    expect(rollbackBtns).toHaveLength(1);
    const turnGitArticle = document.querySelector('[data-turn-id="turn-git"]') as HTMLElement;
    const turnNoGitArticle = document.querySelector('[data-turn-id="turn-nogit"]') as HTMLElement;
    const turnLegacyArticle = document.querySelector('[data-turn-id="turn-legacy"]') as HTMLElement;
    expect(within(turnGitArticle).getByRole("button", { name: /回滚到此轮前/ })).toBeTruthy();
    expect(within(turnNoGitArticle).queryByRole("button", { name: /回滚到此轮前/ })).toBeNull();
    expect(within(turnLegacyArticle).queryByRole("button", { name: /回滚到此轮前/ })).toBeNull();
  });

  it("P1-5 & P1-6: ThreadApprovalBar renders structured command/file summary, raw JSON details and Stdio ACP audit note; Timeline renders permission_resolved", () => {
    const cmdReq: PermissionRequest = {
      request_id: "req-cmd",
      node_id: "local",
      thread_id: "t-1",
      turn_id: "turn-1",
      tool_name: "bash",
      summary: JSON.stringify({
        command: "rm -rf ./build && pnpm test",
        explanation: "Clean build output and run unit tests",
      }),
      options: ["allow_once", "allow_always", "reject_once"],
      created_at_ms: 1_700_000_000_000,
    };

    const { rerender, container } = render(
      <ThreadApprovalBar
        requests={[cmdReq]}
        adapter={{ slot: "codex" }}
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
      />,
    );

    expect(EMOJI_OR_SYMBOL_ICON_RE.test(container.textContent ?? "")).toBe(false);
    expect(screen.getByText("$ rm -rf ./build && pnpm test")).toBeTruthy();
    expect(screen.getByText("Clean build output and run unit tests")).toBeTruthy();
    expect(screen.getByText("查看原始参数")).toBeTruthy();
    expect(screen.getByText("拒绝理由会记入时间线审计")).toBeTruthy();

    // File edit approval with Pi engine: shows file path highlight, hides Stdio ACP audit disclaimer
    const fileReq: PermissionRequest = {
      ...cmdReq,
      request_id: "req-file",
      tool_name: "write_file",
      summary: JSON.stringify({
        file_path: "src/main.ts",
        explanation: "Update entrypoint",
      }),
    };
    rerender(
      <ThreadApprovalBar
        requests={[fileReq]}
        adapter={{ slot: "system_pi" }}
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
      />,
    );
    expect(screen.getByText("src/main.ts")).toBeTruthy();
    expect(screen.getByText("Update entrypoint")).toBeTruthy();
    expect(screen.getByText("查看原始参数")).toBeTruthy();
    expect(screen.queryByText("拒绝理由会记入时间线审计")).toBeNull();

    // Timeline renders permission_resolved inside activity group with decision + reason
    render(
      <Timeline
        busy={false}
        onRollback={vi.fn()}
        events={[
          makeEvent(1, "turn_started", { has_checkpoint: true }),
          makeEvent(2, "user_message", { text: "Run check" }),
          makeEvent(3, "permission_requested", { request_id: "req-1", tool_name: "bash" }),
          makeEvent(4, "permission_resolved", {
            request_id: "req-1",
            decision: "reject_once",
            reason: "Avoid rm -rf please",
          }),
          makeEvent(5, "permission_resolved", {
            request_id: "req-2",
            decision: "allow_once",
            reason: null,
          }),
          makeEvent(6, "turn_completed", { final_text: "Adjusted plan" }),
        ]}
      />,
    );

    expect(screen.getByText(/已拒绝/)).toBeTruthy();
    expect(screen.getByText(/Avoid rm -rf please/)).toBeTruthy();
    expect(screen.getByText(/已允许/)).toBeTruthy();
  });
});

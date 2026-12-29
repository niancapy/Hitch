import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CachedAgentCapability,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ThreadHandoffResult,
  UiSurfacePreferences,
  WorkerProfile,
} from "@hitch/protocol";
import { adapterDisplayName, adapterSlotDisplayName, Composer, HandoffDialog, HandoffSummary, Settings } from "../src";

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
  node_id: "node-a",
  display_name: "Node A",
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
    { ...baseSlot, adapter: { slot: "builtin_pi" }, label: "BuiltinPi", enabled: true },
    { ...baseSlot, adapter: { slot: "system_pi" }, label: "SystemPi", enabled: true },
  ],
  agent_probes: [],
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

describe("Item 69 Package 3 blind review fixes (ui-core)", () => {
  it("[P0-1] protects uncommitted user permission_mode edits against stale prop updates on the same thread", async () => {
    const onEnqueue = vi.fn().mockResolvedValue(true);
    const { rerender } = render(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={sampleSnapshot}
        threadId="t-1"
        permissionMode="ask"
        threadRunning
        busy={false}
        text="Next queued task"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
        onEnqueue={onEnqueue}
      />,
    );

    const permBtn = screen.getByRole("button", { name: /权限模式/ });
    expect(permBtn.getAttribute("data-permission-mode")).toBe("ask");

    // User manually picks full_access for the next draft/queued message
    fireEvent.click(permBtn);
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("full_access");

    // Stale previous auto response / reconnect thread.list updates permissionMode prop to "auto"
    rerender(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={sampleSnapshot}
        threadId="t-1"
        permissionMode="auto"
        threadRunning
        busy={false}
        text="Next queued task"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
        onEnqueue={onEnqueue}
      />,
    );

    // Must NOT overwrite user's uncommitted full_access choice with auto!
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("full_access");

    // Submitting to queue must freeze permission_mode as "full_access", NOT "auto"
    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);
    expect(onEnqueue).toHaveBeenCalledWith(
      "Next queued task",
      expect.objectContaining({ permission_mode: "full_access" }),
      "Next queued task",
    );

    // Switching to another thread resets cleanly to the new thread's permissionMode
    rerender(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={sampleSnapshot}
        threadId="t-2"
        permissionMode="auto"
        threadRunning={false}
        busy={false}
        text=""
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
      />,
    );
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("auto");
  });

  it("[P0-3] Settings refuses to render ProviderEditor when providers.node_id mismatches snapshot.node_id", () => {
    const nodeB: NodeSettingsSnapshot = {
      ...sampleSnapshot,
      node_id: "node-b",
      display_name: "Remote Node B",
      config_revision: 9,
    };
    const onSave = vi.fn();

    render(
      <Settings
        snapshot={nodeB}
        localNodeId="node-a"
        section="models"
        prefs={samplePrefs}
        providers={{
          node_id: "node-a",
          config_revision: 1,
          providers: [
            {
              name: "anthropic",
              api: "anthropic-messages",
              base_url: "https://api.anthropic.com",
              models: ["claude-sonnet-4"],
              has_api_key: true,
            },
          ],
        }}
        onSavePrefs={vi.fn()}
        onPatch={vi.fn()}
        onSave={onSave}
        onProbe={vi.fn()}
        onRefresh={vi.fn()}
        busy={false}
      />,
    );

    expect(screen.getByRole("heading", { name: "Remote Node B" })).toBeTruthy();
    // Must NEVER display or allow saving Node A's providers under Node B's settings page!
    expect(screen.queryByRole("button", { name: "保存供应商" })).toBeNull();
    expect(screen.queryByDisplayValue("https://api.anthropic.com")).toBeNull();
  });

  it("[P1-4] Composer resolves effective default model when effort changes with empty model, and shows inline alert when no model can be resolved", () => {
    const onSendResolved = vi.fn().mockResolvedValue(true);
    const capabilities: CachedAgentCapability[] = [
      {
        adapter_slot: "codex",
        capability_source_version: "0.180.0",
        models: ["gpt-5.3-codex", "o4-mini"],
        modes: ["ask", "auto", "full_access"],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 1_700_000_000_000,
      },
    ];

    // Case A: capabilities has a candidate model -> auto-resolves default model alongside effort
    const { unmount } = render(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={sampleSnapshot}
        capabilities={capabilities}
        busy={false}
        text="Analyze codebase"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSendResolved}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择模型与智能体" })).getByRole("button", { name: "推理强度：高" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);

    expect(onSendResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Analyze codebase",
        model: "gpt-5.3-codex",
        effort: "high",
      }),
    );

    unmount();

    // Case B: no default_model, no modelEvent, and empty capabilities -> shows inline alert and refuses silent drop
    const onSendNoModel = vi.fn().mockResolvedValue(true);
    render(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={sampleSnapshot}
        capabilities={[]}
        busy={false}
        text="Analyze codebase"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSendNoModel}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择模型与智能体" })).getByRole("button", { name: "推理强度：高" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("alert").textContent).toMatch(/模型/);

    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);
    expect(onSendNoModel).not.toHaveBeenCalled();
  });

  it("[P1-5] HandoffDialog and HandoffSummary render Hitch Agent and Pi instead of builtin_pi and system_pi", () => {
    const profiles: WorkerProfile[] = [
      {
        profile_id: "p-builtin",
        name: "Architect",
        description: "",
        primary_adapter: { slot: "builtin_pi" },
        default_node_id: "node-a",
        default_model: null,
        default_effort: null,
        system_prompt_prefix: null,
        fallback_chain: [],
        max_turn_budget_usd: null,
        updated_at_ms: 1,
      },
      {
        profile_id: "p-system",
        name: "LocalPi",
        description: "",
        primary_adapter: { slot: "system_pi" },
        default_node_id: "node-a",
        default_model: null,
        default_effort: null,
        system_prompt_prefix: null,
        fallback_chain: [],
        max_turn_budget_usd: null,
        updated_at_ms: 2,
      },
    ];

    const handoffResult: ThreadHandoffResult = {
      from_thread_id: "t-1",
      to_thread_id: "t-2",
      to_node_id: "node-a",
      to_adapter: { slot: "system_pi" },
      handoff_context: {
        from_thread_id: "t-1",
        from_node_id: "node-a",
        from_adapter: { slot: "builtin_pi" },
        goal_summary: "Finish fixes",
        completed_steps: [],
        touched_files: [],
        diff_excerpt: null,
        next_instruction: "",
      },
    };

    const { container } = render(
      <>
        <HandoffDialog
          profiles={profiles}
          nodes={[{ id: "node-a", name: "Node A", online: true }]}
          current={{ node_id: "node-a", agent_configs: sampleSnapshot.agent_configs }}
          busy={false}
          error=""
          onLoadNode={vi.fn()}
          onClose={vi.fn()}
          onSubmit={vi.fn()}
        />
        <HandoffSummary result={handoffResult} deviceName={() => "Node A"} />
      </>,
    );

    const dialogText = document.body.textContent ?? "";
    expect(dialogText).toContain("Architect · Hitch Agent");
    expect(dialogText).toContain("LocalPi · Pi");
    expect(dialogText).not.toContain("builtin_pi");
    expect(dialogText).not.toContain("system_pi");

    const summaryText = container.textContent ?? "";
    expect(summaryText).toContain("Node A / Hitch Agent");
    expect(summaryText).toContain("Node A / Pi");
    expect(summaryText).not.toContain("builtin_pi");
    expect(summaryText).not.toContain("system_pi");
  });
});

describe("Item 69 Package 3 final 4 polish regressions (ui-core)", () => {
  it("[P1-4] clearing both existing model and non-empty effort resolves effective default model or shows inline alert without silently skipping", () => {
    const modelEvent = {
      thread_id: "t-1",
      turn_id: "turn-1",
      item_id: null,
      seq: 1,
      event_kind: "model_changed" as const,
      payload: { model: "o4-mini", effort: "high" },
      created_at_ms: 1_700_000_000_100,
    };

    // Case A: default_model exists -> clearing both model & effort resolves default model with effort: null
    const onSendResolved = vi.fn().mockResolvedValue(true);
    const snapshotWithDefault: NodeSettingsSnapshot = {
      ...sampleSnapshot,
      agent_configs: [
        { ...baseSlot, default_model: "gpt-5.3-codex" },
        ...sampleSnapshot.agent_configs.slice(1),
      ],
    };
    const { unmount } = render(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={snapshotWithDefault}
        threadId="t-1"
        adapter={{ slot: "codex" }}
        modelEvent={modelEvent}
        busy={false}
        text="Reset model and effort"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSendResolved}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dlgA = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dlgA).getByRole("button", { name: "重置推理强度" }));
    fireEvent.click(within(dlgA).getByRole("button", { name: "手动输入模型 ID…" }));
    fireEvent.change(within(dlgA).getByLabelText("自定义模型 ID"), { target: { value: "" } });
    fireEvent.click(within(dlgA).getByRole("button", { name: "应用" }));
    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);

    expect(onSendResolved).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Reset model and effort",
        model: "gpt-5.3-codex",
        effort: null,
        effortChanged: true,
      }),
    );

    unmount();

    // Case B: NO default_model and empty capabilities -> clearing both model & effort shows inline alert and refuses silent submit
    const onSendBlocked = vi.fn().mockResolvedValue(true);
    const { unmount: unmountB } = render(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={sampleSnapshot}
        capabilities={[]}
        threadId="t-1"
        adapter={{ slot: "codex" }}
        modelEvent={modelEvent}
        busy={false}
        text="Cannot reset silently"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSendBlocked}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dlgB = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dlgB).getByRole("button", { name: "重置推理强度" }));
    fireEvent.click(within(dlgB).getByRole("button", { name: "手动输入模型 ID…" }));
    fireEvent.change(within(dlgB).getByLabelText("自定义模型 ID"), { target: { value: "" } });
    fireEvent.click(within(dlgB).getByRole("button", { name: "应用" }));
    expect(screen.getByRole("alert").textContent).toMatch(/模型/);

    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);
    expect(onSendBlocked).not.toHaveBeenCalled();

    unmountB();

    // Case C: clearing non-empty effort alone when model is empty & no default model -> shows inline alert and blocks submit
    const onSendEffortClearBlocked = vi.fn().mockResolvedValue(true);
    const snapshotWithEffortOnly: NodeSettingsSnapshot = {
      ...sampleSnapshot,
      agent_configs: [
        { ...baseSlot, default_model: null, default_effort: "high" },
        ...sampleSnapshot.agent_configs.slice(1),
      ],
    };
    render(
      <Composer
        nodes={[{ id: "node-a", name: "Node A" }]}
        snapshot={snapshotWithEffortOnly}
        capabilities={[]}
        threadId="t-1"
        adapter={{ slot: "codex" }}
        busy={false}
        text="Clear effort only"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSendEffortClearBlocked}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dlgC = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dlgC).getByRole("button", { name: "重置推理强度" }));
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("alert").textContent).toMatch(/模型/);

    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);
    expect(onSendEffortClearBlocked).not.toHaveBeenCalled();
  });

  it("[P1-5] adapterDisplayName, adapterSlotDisplayName and Settings consistently render Hitch Agent and Pi without 内置", () => {
    expect(adapterDisplayName({ slot: "builtin_pi" })).toBe("Hitch Agent");
    expect(adapterDisplayName({ slot: "builtin_pi" }, { compact: true })).toBe("Hitch Agent");
    expect(adapterDisplayName({ slot: "system_pi" })).toBe("Pi");
    expect(adapterSlotDisplayName("builtin_pi")).toBe("Hitch Agent");
    expect(adapterSlotDisplayName("system_pi")).toBe("Pi");

    const { container } = render(
      <Settings
        snapshot={sampleSnapshot}
        localNodeId="node-a"
        section="models"
        prefs={samplePrefs}
        providers={{ node_id: "node-a", config_revision: 1, providers: [] }}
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
    expect(text).toContain("Pi");
    expect(text).not.toContain("内置");
    expect(screen.getByRole("switch", { name: "Hitch Agent" })).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Pi" })).toBeTruthy();
  });
});

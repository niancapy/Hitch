import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  BotGroupRecord,
  CachedAgentCapability,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  QueuedMessage,
  ThreadEvent,
} from "@hitch/protocol";
import {
  Composer,
  OrcaSidebar,
  resolveEffectiveReasoningEffort,
  sanitizeOrcaSidebarPreferences,
  type SidebarBotFolder,
} from "../src";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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
  builtin_pi_providers: [],
  agent_configs: [
    { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true, default_model: "gpt-5.4", default_effort: "high" },
    { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: true, default_model: "claude-sonnet-4", default_effort: "medium" },
    { ...baseSlot, adapter: { slot: "antigravity" }, label: "Antigravity", enabled: true, default_model: "gemini-neon", default_effort: "low" },
  ],
  agent_probes: [],
};

const capabilitiesWithRichModels = [
  {
    adapter_slot: "codex",
    capability_source_version: "1",
    models: ["gpt-5.4", "codex-tiny", "codex-fast"],
    model_entries: [
      { id: "gpt-5.4", display_name: "GPT-5.4", reasoning_efforts: ["low", "medium", "high", "xhigh"], default_effort: "medium" },
      { id: "codex-tiny", display_name: "Codex Tiny", reasoning_efforts: [], default_effort: null },
      { id: "codex-fast", display_name: "Codex Fast", reasoning_efforts: ["low", "medium"], default_effort: "low" },
    ],
    modes: [],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1,
  },
  {
    adapter_slot: "claude",
    capability_source_version: "1",
    models: ["claude-sonnet-4"],
    model_entries: [
      { id: "claude-sonnet-4", display_name: "Claude Sonnet 4", reasoning_efforts: ["low", "medium"], default_effort: "medium" },
    ],
    modes: [],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1,
  },
  {
    adapter_slot: "antigravity",
    capability_source_version: "1",
    models: ["gemini-neon", "gemini-flash-lite"],
    model_entries: [
      { id: "gemini-neon", display_name: "Gemini Neon", reasoning_efforts: ["low", "medium", "high"], default_effort: "medium" },
      { id: "gemini-flash-lite", display_name: "Gemini Flash Lite", reasoning_efforts: [], default_effort: null },
    ],
    modes: [],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1,
  },
] as unknown as CachedAgentCapability[];

function makeDeepFolderChain(count: number): SidebarBotFolder[] {
  const folders: SidebarBotFolder[] = [];
  for (let i = 0; i < count; i += 1) {
    folders.push({
      id: `f-${i}`,
      name: `Folder ${i}`,
      collapsed: false,
      parentFolderId: i === 0 ? null : `f-${i - 1}`,
    });
  }
  return folders;
}

function measureMaxFolderDepth(folders: readonly SidebarBotFolder[]): number {
  const byId = new Map(folders.map(f => [f.id, f]));
  let maxDepth = 0;
  for (const folder of folders) {
    let depth = 1;
    let cur = folder.parentFolderId ?? null;
    const seen = new Set<string>([folder.id]);
    while (cur && byId.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      depth += 1;
      cur = byId.get(cur)!.parentFolderId ?? null;
    }
    if (depth > maxDepth) maxDepth = depth;
  }
  return maxDepth;
}

describe("Item 78-B Review Fixes (ui-core)", () => {
  it("P0-1: handles 6000-deep acyclic botFolders chain without stack overflow and caps nesting depth to <= 12", () => {
    const deepFolders = makeDeepFolderChain(6000);
    const sanitized = sanitizeOrcaSidebarPreferences({
      botsExpanded: false,
      botFolders: deepFolders,
      botFolderMap: { "bot:b1": "f-5999" },
    });

    expect(sanitized.botFolders?.length).toBe(6000);
    expect(measureMaxFolderDepth(sanitized.botFolders ?? [])).toBeLessThanOrEqual(12);

    // Rendering OrcaSidebar with collapsed Bots and 6000-deep raw chain must NOT throw RangeError
    expect(() =>
      render(
        <OrcaSidebar
          bots={[]}
          groups={[]}
          projects={[]}
          mounts={[]}
          threads={[]}
          terminals={[]}
          onlineDevices={[]}
          localNodeId="local"
          selectedId=""
          busy={false}
          shortcutLabel="Ctrl+K"
          preferences={{
            botsExpanded: false,
            botFolders: deepFolders,
            botFolderMap: { "bot:b1": "f-5999" },
          }}
          onOpenCommandPalette={vi.fn()}
          onNewChat={vi.fn()}
          onOpenBot={vi.fn()}
          onCreateBot={vi.fn()}
          onSelectThread={vi.fn()}
          onSelectTerminal={vi.fn()}
          onCloseTerminal={vi.fn()}
          onOpenDeviceTerminal={vi.fn()}
        />,
      ),
    ).not.toThrow();
  });

  it("P0-2: safely renders OrcaSidebar when group.members is a malformed non-array object", () => {
    const malformedGroup = {
      group_id: "g-bad",
      name: "畸形群聊",
      description: "测试防御",
      created_at_ms: 1,
      last_hlc_key: "1",
      deleted: false,
      members: {},
    } as unknown as BotGroupRecord;

    expect(() =>
      render(
        <OrcaSidebar
          bots={[]}
          groups={[malformedGroup]}
          projects={[]}
          mounts={[]}
          threads={[]}
          terminals={[]}
          onlineDevices={[]}
          localNodeId="local"
          selectedId=""
          busy={false}
          shortcutLabel="Ctrl+K"
          preferences={{ botsExpanded: true }}
          onOpenCommandPalette={vi.fn()}
          onNewChat={vi.fn()}
          onOpenBot={vi.fn()}
          onCreateBot={vi.fn()}
          onOpenGroup={vi.fn()}
          onSelectThread={vi.fn()}
          onSelectTerminal={vi.fn()}
          onCloseTerminal={vi.fn()}
          onOpenDeviceTerminal={vi.fn()}
        />,
      ),
    ).not.toThrow();

    expect(screen.getByText("畸形群聊")).toBeTruthy();
    expect(screen.getByText(/0 成员/)).toBeTruthy();
  });

  it("P1-1: preserves cross-engine search pick back to original thread engine when thread already has model_changed", async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const existingModelEvent: ThreadEvent = {
      thread_id: "t-1",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "codex-fast", effort: "low" },
    };

    render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={capabilitiesWithRichModels}
        threadId="t-1"
        adapter={{ slot: "codex" }}
        modelEvent={existingModelEvent}
        busy={false}
        text="切回 Codex 新模型"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    // Open ModelPickerPopover, switch rail to Claude, then search for "Codex Tiny" and pick it
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Claude" }));

    const searchInput = within(dialog).getByRole("textbox", { name: "搜索所有模型和智能体" });
    fireEvent.change(searchInput, { target: { value: "Codex Tiny" } });
    fireEvent.click(within(dialog).getByRole("option", { name: /Codex Tiny/ }));

    // Trigger pill must reflect Codex Tiny (NOT overwritten back to Codex Fast!)
    const trigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(trigger.textContent).toContain("Codex Tiny");
    expect(trigger.textContent).not.toContain("Codex Fast");

    // Submit MUST report modelChanged: true and model: "codex-tiny"
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: { slot: "codex" },
        model: "codex-tiny",
        modelChanged: true,
        effort: null,
      }),
    );
  });

  it("P1-2: clears stale reasoning effort when switching to a model with empty reasoning_efforts or downgrades unsupported effort", () => {
    const onSend = vi.fn().mockResolvedValue(true);

    render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={capabilitiesWithRichModels}
        busy={false}
        text="无推理档位模型"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    // Initially on codex / gpt-5.4 with effort "high"
    const initialTrigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(initialTrigger.textContent).toContain("高");

    // Switch to codex-fast (supports ["low", "medium"], default_effort: "low") -> unsupported "high" must reconcile to "low"
    fireEvent.click(initialTrigger);
    let dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("option", { name: /Codex Fast/ }));
    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("低");

    // Switch back to gpt-5.4 and pick "high" again, then switch to codex-tiny (reasoning_efforts: []) -> effort MUST be cleared
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("option", { name: /GPT-5\.4/ }));
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("button", { name: "推理强度：高" }));
    fireEvent.click(within(dialog).getByRole("option", { name: /Codex Tiny/ }));

    const tinyTrigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(tinyTrigger.textContent).toContain("Codex Tiny");
    expect(tinyTrigger.textContent).not.toContain("高");

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: { slot: "codex" },
        model: "codex-tiny",
        effort: null,
      }),
    );
  });

  it("P1-3: resets stale model and reasoning effort when switching engine during queued message editing", async () => {
    const onSaveQueueEdit = vi.fn().mockResolvedValue(true);
    const queuedItem: QueuedMessage = {
      queue_id: "q-1",
      thread_id: "t-1",
      position: 0,
      status: "queued",
      text: "排队任务",
      attachments: [],
      created_at_ms: 1000,
      updated_at_ms: 1000,
      frozen_config: {
        agent_slot: "codex",
        model: "gpt-5.4",
        effort: "xhigh",
        permission_mode: "ask",
      },
    };

    render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={capabilitiesWithRichModels}
        threadId="t-1"
        adapter={{ slot: "codex" }}
        busy={false}
        threadRunning
        text=""
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
        queueItems={[queuedItem]}
        onEnqueue={vi.fn().mockResolvedValue(true)}
        onSaveQueueEdit={onSaveQueueEdit}
      />,
    );

    // Enter queue edit mode
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    expect(screen.getByText(/正在编辑第 1 条排队消息/)).toBeTruthy();

    // Open model picker and switch engine rail from Codex to Claude (without clicking a specific model)
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Claude" }));
    fireEvent.keyDown(window, { key: "Escape" });

    // Save queue edit -> MUST NOT retain Codex's old gpt-5.4 or xhigh!
    fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    expect(onSaveQueueEdit).toHaveBeenCalledWith(
      "q-1",
      "排队任务",
      expect.objectContaining({
        agent_slot: "claude",
        model: "claude-sonnet-4",
        effort: "medium",
      }),
      [],
    );
  });

  it("P1-7: clamps ModelPickerPopover maxHeight and bottom edge within [8, viewportHeight - 8] on a 320px short viewport", () => {
    const origInnerHeight = window.innerHeight;
    const origInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 320 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 600 });

    const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("orca-model-trigger")) {
        return {
          left: 360,
          right: 540,
          top: 280,
          bottom: 310,
          width: 180,
          height: 30,
          x: 360,
          y: 280,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.classList.contains("orca-mp-popover")) {
        return {
          left: 0,
          right: 380,
          top: 0,
          bottom: 368,
          width: 380,
          height: 368,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBCR.call(this);
    });

    try {
      render(
        <Composer
          nodes={[{ id: "local", name: "MacBook-Pro" }]}
          snapshot={snapshot}
          capabilities={capabilitiesWithRichModels}
          busy={false}
          text=""
          onTextChange={vi.fn()}
          onNodeChange={vi.fn()}
          onSend={vi.fn().mockResolvedValue(true)}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
      const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });

      const top = Number.parseFloat(dialog.style.top);
      const left = Number.parseFloat(dialog.style.left);
      const width = Number.parseFloat(dialog.style.width);
      const maxHeight = Number.parseFloat(dialog.style.maxHeight);

      expect(Number.isFinite(maxHeight)).toBe(true);
      expect(maxHeight).toBe(304); // Math.max(160, Math.min(440, 320 - 16))
      expect(top).toBeGreaterThanOrEqual(8);
      expect(left).toBeGreaterThanOrEqual(8);
      expect(left + width).toBeLessThanOrEqual(600 - 8);
      const effectiveHeight = Math.min(368, maxHeight);
      expect(top + effectiveHeight).toBeLessThanOrEqual(320 - 8);
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
    }
  });

  it("R2 P1-1: keeps explicit cross-engine Codex Tiny selection when Claude or Codex defaults update asynchronously", () => {
    const onSend = vi.fn().mockResolvedValue(true);
    const existingModelEvent: ThreadEvent = {
      thread_id: "t-r2-1",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "codex-fast", effort: "low" },
    };

    const { rerender } = render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={capabilitiesWithRichModels}
        threadId="t-r2-1"
        adapter={{ slot: "codex" }}
        modelEvent={existingModelEvent}
        busy={false}
        text="验证异步默认值不覆盖"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    // Switch rail to Claude, then search across engines and pick Codex Tiny
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Claude" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "搜索所有模型和智能体" }), {
      target: { value: "Codex Tiny" },
    });
    fireEvent.click(within(dialog).getByRole("option", { name: /Codex Tiny/ }));

    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("Codex Tiny");

    // Simulate async save of Claude defaults flowing back into snapshot
    const snapshotAfterClaudeSave: NodeSettingsSnapshot = {
      ...snapshot,
      config_revision: 2,
      agent_configs: snapshot.agent_configs.map(cfg =>
        cfg.adapter.slot === "claude"
          ? { ...cfg, default_model: "claude-opus-4", default_effort: "high" }
          : cfg,
      ),
    };
    rerender(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshotAfterClaudeSave}
        capabilities={capabilitiesWithRichModels}
        threadId="t-r2-1"
        adapter={{ slot: "codex" }}
        modelEvent={existingModelEvent}
        busy={false}
        text="验证异步默认值不覆盖"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    // Must still keep Codex Tiny (NOT overwritten back to Codex Fast)
    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("Codex Tiny");

    // Simulate Codex defaults also updating while user's explicit selection is uncommitted
    const snapshotAfterCodexSave: NodeSettingsSnapshot = {
      ...snapshotAfterClaudeSave,
      config_revision: 3,
      agent_configs: snapshotAfterClaudeSave.agent_configs.map(cfg =>
        cfg.adapter.slot === "codex"
          ? { ...cfg, default_model: "gpt-5.4", default_effort: "xhigh" }
          : cfg,
      ),
    };
    rerender(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshotAfterCodexSave}
        capabilities={capabilitiesWithRichModels}
        threadId="t-r2-1"
        adapter={{ slot: "codex" }}
        modelEvent={existingModelEvent}
        busy={false}
        text="验证异步默认值不覆盖"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("Codex Tiny");

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: { slot: "codex" },
        model: "codex-tiny",
        modelChanged: true,
        effort: null,
      }),
    );
  });

  it("R2 P1-2: preserves thread minimal and null reasoning effort without rewriting to high when reasoning_efforts metadata is unknown", () => {
    const unknownEffortCapabilities: CachedAgentCapability[] = [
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
    ];

    // Case A: existing thread has effort: "minimal" while slot default_effort is "high"
    const onSendMinimal = vi.fn().mockResolvedValue(true);
    const minimalEvent: ThreadEvent = {
      thread_id: "t-minimal",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "gpt-5.4", effort: "minimal" },
    };

    const { unmount } = render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={unknownEffortCapabilities}
        threadId="t-minimal"
        adapter={{ slot: "codex" }}
        modelEvent={minimalEvent}
        busy={false}
        text="保留 minimal"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSendMinimal}
      />,
    );

    const minimalTrigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(minimalTrigger.textContent).toContain("极低");
    expect(minimalTrigger.textContent).not.toContain("高");

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSendMinimal).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: { slot: "codex" },
        model: "",
        effort: "minimal",
        modelChanged: false,
        effortChanged: false,
      }),
    );

    unmount();

    // Case B: existing thread has effort: null while slot default_effort is "high"
    const onSendNull = vi.fn().mockResolvedValue(true);
    const nullEffortEvent: ThreadEvent = {
      thread_id: "t-null",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "gpt-5.4", effort: null },
    };

    render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={unknownEffortCapabilities}
        threadId="t-null"
        adapter={{ slot: "codex" }}
        modelEvent={nullEffortEvent}
        busy={false}
        text="保留 null"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSendNull}
      />,
    );

    const nullTrigger = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(nullTrigger.textContent).not.toContain("高");

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSendNull).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: { slot: "codex" },
        model: "",
        effort: null,
        modelChanged: false,
        effortChanged: false,
      }),
    );
  });

  it("R2 P1-3: reconciles stale low effort to null/empty on send, enqueue, and queue edit after capabilities refresh explicitly returns reasoning_efforts: []", async () => {
    const unknownCaps: CachedAgentCapability[] = [
      {
        adapter_slot: "codex",
        capability_source_version: "1",
        models: ["codex-tiny"],
        modes: [],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 1,
      },
    ];
    const emptyEffortCaps = [
      {
        adapter_slot: "codex",
        capability_source_version: "2",
        models: ["codex-tiny"],
        model_entries: [
          { id: "codex-tiny", display_name: "Codex Tiny", reasoning_efforts: [], default_effort: null },
        ],
        modes: [],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 2,
      },
    ] as unknown as CachedAgentCapability[];

    const initialLowEvent: ThreadEvent = {
      thread_id: "t-refresh",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "codex-tiny", effort: "low" },
    };

    // Part A: Send path
    const onSend = vi.fn().mockResolvedValue(true);
    const { rerender, unmount } = render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={unknownCaps}
        threadId="t-refresh"
        adapter={{ slot: "codex" }}
        modelEvent={initialLowEvent}
        busy={false}
        text="刷新后发送"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("低");

    // Capabilities refresh returns reasoning_efforts: []
    rerender(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={emptyEffortCaps}
        threadId="t-refresh"
        adapter={{ slot: "codex" }}
        modelEvent={initialLowEvent}
        busy={false}
        text="刷新后发送"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    const triggerAfterRefresh = screen.getByRole("button", { name: /选择模型与智能体/ });
    expect(triggerAfterRefresh.textContent).not.toContain("低");

    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: { slot: "codex" },
        model: "codex-tiny",
        effort: null,
        effortChanged: true,
      }),
    );

    unmount();

    // Part B: Enqueue & Queue edit paths
    const onEnqueue = vi.fn().mockResolvedValue(true);
    const onSaveQueueEdit = vi.fn().mockResolvedValue(true);
    const queuedItem: QueuedMessage = {
      queue_id: "q-refresh",
      thread_id: "t-refresh",
      position: 0,
      status: "queued",
      text: "旧排队消息",
      attachments: [],
      created_at_ms: 1000,
      updated_at_ms: 1000,
      frozen_config: {
        agent_slot: "codex",
        model: "codex-tiny",
        effort: "low",
        permission_mode: "ask",
      },
    };

    const { rerender: rerenderQueue } = render(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={unknownCaps}
        threadId="t-refresh"
        adapter={{ slot: "codex" }}
        modelEvent={initialLowEvent}
        busy={false}
        threadRunning
        text="新排队消息"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
        queueItems={[queuedItem]}
        onEnqueue={onEnqueue}
        onSaveQueueEdit={onSaveQueueEdit}
      />,
    );

    // Refresh capabilities to reasoning_efforts: [] while running -> enqueue must NOT carry stale low effort
    rerenderQueue(
      <Composer
        nodes={[{ id: "local", name: "MacBook-Pro" }]}
        snapshot={snapshot}
        capabilities={emptyEffortCaps}
        threadId="t-refresh"
        adapter={{ slot: "codex" }}
        modelEvent={initialLowEvent}
        busy={false}
        threadRunning
        text="新排队消息"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={vi.fn().mockResolvedValue(true)}
        queueItems={[queuedItem]}
        onEnqueue={onEnqueue}
        onSaveQueueEdit={onSaveQueueEdit}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "加入队列" }));
    });
    expect(onEnqueue).toHaveBeenCalledWith(
      "新排队消息",
      expect.not.objectContaining({ effort: "low" }),
      "新排队消息",
    );
    expect(onEnqueue.mock.calls[0]?.[1]?.effort).toBeUndefined();

    // Enter queue edit for q-refresh (which stored stale effort: "low") and save -> must clear effort
    fireEvent.click(screen.getByRole("button", { name: /编辑/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存修改" }));
    });
    expect(onSaveQueueEdit).toHaveBeenCalledTimes(1);
    expect(onSaveQueueEdit.mock.calls[0]?.[2]?.effort).toBeUndefined();
  });

  it("R2 P1-4: repositions ModelPickerPopover via ResizeObserver and list-length updates when same-engine models grow from 1 to 12 in a 600x320 viewport", () => {
    const origInnerHeight = window.innerHeight;
    const origInnerWidth = window.innerWidth;
    const origResizeObserver = globalThis.ResizeObserver;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 320 });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 600 });

    let popoverHeight = 120;
    const observedTargets: Element[] = [];
    const roCallbacks: ResizeObserverCallback[] = [];
    class MockResizeObserver {
      private cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
        roCallbacks.push(cb);
      }
      observe(target: Element) {
        observedTargets.push(target);
      }
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    const origGetBCR = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("orca-model-trigger")) {
        return {
          left: 360,
          right: 540,
          top: 280,
          bottom: 310,
          width: 180,
          height: 30,
          x: 360,
          y: 280,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.classList.contains("orca-mp-popover")) {
        return {
          left: 0,
          right: 380,
          top: 0,
          bottom: popoverHeight,
          width: 380,
          height: popoverHeight,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return origGetBCR.call(this);
    });

    const oneModelCaps: CachedAgentCapability[] = [
      {
        adapter_slot: "codex",
        capability_source_version: "1",
        models: ["codex-1"],
        modes: [],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 1,
      },
    ];
    const twelveModelCaps: CachedAgentCapability[] = [
      {
        adapter_slot: "codex",
        capability_source_version: "2",
        models: Array.from({ length: 12 }, (_, idx) => `codex-${idx + 1}`),
        modes: [],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 2,
      },
    ];

    try {
      const { rerender } = render(
        <Composer
          nodes={[{ id: "local", name: "MacBook-Pro" }]}
          snapshot={snapshot}
          capabilities={oneModelCaps}
          busy={false}
          text=""
          onTextChange={vi.fn()}
          onNodeChange={vi.fn()}
          onSend={vi.fn().mockResolvedValue(true)}
        />,
      );

      fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
      const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
      expect(observedTargets).toContain(dialog);

      // Initially 1 model, height = 120 -> top = 280 - 120 - 8 = 152
      expect(Number.parseFloat(dialog.style.top)).toBe(152);

      // Same engine refreshes from 1 model to 12 models, height grows to 368
      popoverHeight = 368;
      rerender(
        <Composer
          nodes={[{ id: "local", name: "MacBook-Pro" }]}
          snapshot={snapshot}
          capabilities={twelveModelCaps}
          busy={false}
          text=""
          onTextChange={vi.fn()}
          onNodeChange={vi.fn()}
          onSend={vi.fn().mockResolvedValue(true)}
        />,
      );

      const topAfterRefresh = Number.parseFloat(dialog.style.top);
      const maxHeight = Number.parseFloat(dialog.style.maxHeight);
      expect(maxHeight).toBe(304);
      expect(topAfterRefresh).toBeGreaterThanOrEqual(8);
      expect(topAfterRefresh + Math.min(popoverHeight, maxHeight)).toBeLessThanOrEqual(320 - 8);

      // Also verify pure ResizeObserver notification alone repositions immediately
      popoverHeight = 140;
      act(() => {
        for (const cb of roCallbacks) {
          cb([] as ResizeObserverEntry[], {} as ResizeObserver);
        }
      });
      expect(Number.parseFloat(dialog.style.top)).toBe(132);

      popoverHeight = 360;
      act(() => {
        for (const cb of roCallbacks) {
          cb([] as ResizeObserverEntry[], {} as ResizeObserver);
        }
      });
      const topAfterRo = Number.parseFloat(dialog.style.top);
      expect(topAfterRo).toBeGreaterThanOrEqual(8);
      expect(topAfterRo + Math.min(popoverHeight, maxHeight)).toBeLessThanOrEqual(320 - 8);
    } finally {
      Object.defineProperty(window, "innerHeight", { configurable: true, value: origInnerHeight });
      Object.defineProperty(window, "innerWidth", { configurable: true, value: origInnerWidth });
      vi.stubGlobal("ResizeObserver", origResizeObserver);
    }
  });

  it("R2 P1-2/3: resolveEffectiveReasoningEffort handles unknown metadata, explicit empty array, and explicit non-empty list", () => {
    // Unknown metadata (undefined): preserve current effort verbatim
    expect(resolveEffectiveReasoningEffort("minimal", undefined, "high")).toBe("minimal");
    expect(resolveEffectiveReasoningEffort(null, undefined, "high")).toBe("");
    expect(resolveEffectiveReasoningEffort("", undefined, "high")).toBe("");

    // Explicit empty list ([]): always zero out
    expect(resolveEffectiveReasoningEffort("low", [], "low")).toBe("");
    expect(resolveEffectiveReasoningEffort("high", [])).toBe("");

    // Explicit non-empty list: keep valid, reconcile unsupported non-empty to valid fallback or empty, keep explicit empty
    expect(resolveEffectiveReasoningEffort("low", ["low", "medium"], "medium")).toBe("low");
    expect(resolveEffectiveReasoningEffort("high", ["low", "medium"], "medium")).toBe("medium");
    expect(resolveEffectiveReasoningEffort("high", ["low", "medium"])).toBe("");
    expect(resolveEffectiveReasoningEffort("high", ["low", "medium"], "xhigh")).toBe("");
    expect(resolveEffectiveReasoningEffort("", ["low", "medium"], "medium")).toBe("");
    expect(resolveEffectiveReasoningEffort(null, ["low", "medium"], "medium")).toBe("");
  });
});

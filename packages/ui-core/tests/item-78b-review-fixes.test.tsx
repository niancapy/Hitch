import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
});

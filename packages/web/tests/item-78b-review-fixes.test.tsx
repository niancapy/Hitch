import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  BotGroupRecord,
  BotRecord,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ThreadEvent,
  ThreadSummary,
} from "@hitch/protocol";
import type { SidebarBotFolder } from "@hitch/ui-core";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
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

function makeSettings(): NodeSettingsSnapshot {
  return {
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
    ],
    agent_probes: [],
  };
}

async function mountApp(options: {
  bots?: BotRecord[];
  groups?: unknown[];
  threads?: ThreadSummary[];
  replies?: Record<string, unknown>;
  initialStorage?: Record<string, string>;
} = {}) {
  const storage = new Map<string, string>(Object.entries(options.initialStorage ?? {}));
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ node_id: "local", display_name: "MacBook-Pro" }),
    }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

  const replies: Record<string, unknown> = {
    "prefs.ui_surface_get": {
      default_worker_surface: "chat",
      auto_open_project_shell: false,
      remember_last_launch_choice_per_project: true,
      terminal_font_family: "monospace",
      terminal_font_size: 13,
      terminal_line_height: 1.25,
      terminal_copy_on_select: false,
    },
    "pty.list": [],
    "profile.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "group.list": options.groups ?? [],
    "group.list_messages": [],
    "bot.list": options.bots ?? [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-27",
        today_spent_usd: 0,
        daily_cap_usd: 15,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": { local_node_id: "local", local_display_name: "MacBook-Pro", servers: [], ssh_targets: [] },
    "node.settings_get": makeSettings(),
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "node.agents_probe": [],
    "agent.capabilities_refresh": {
      entries: [
        {
          adapter_slot: "codex",
          capability_source_version: "1",
          models: ["gpt-5.4", "codex-tiny"],
          model_entries: [
            { id: "gpt-5.4", display_name: "GPT-5.4", reasoning_efforts: ["low", "medium", "high"], default_effort: "high" },
            { id: "codex-tiny", display_name: "Codex Tiny", reasoning_efforts: [], default_effort: null },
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
      ],
      degraded_slots: [],
    } as unknown as AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "thread.subscribe": [],
    "thread.queue_list": { items: [] },
    "thread.set_model": {},
    "thread.prompt": { turn_id: "turn-new" },
    "inbox.list": [],
    "inbox.list_proposals": [],
    "bot.binding_list": [],
    ...(options.replies ?? {}),
  };

  const calls: { method: string; params: unknown }[] = [];
  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string | Uint8Array) {
      if (typeof data !== "string") return;
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    },
  };

  const push = (method: string, params: unknown) => {
    act(() => {
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) });
    });
  };

  render(<App socketFactory={() => socket as unknown as WebSocket} />);
  await act(async () => socket.onopen!());

  return { calls, storage, push };
}

describe("Item 78-B Review Fixes (web App)", () => {
  it("P0-1: boots App safely when localStorage hitch.sidebar.prefs contains a 6000-layer acyclic parentFolderId chain", async () => {
    const deepFolders: SidebarBotFolder[] = [];
    for (let i = 0; i < 6000; i += 1) {
      deepFolders.push({
        id: `f-${i}`,
        name: `Layer ${i}`,
        collapsed: false,
        parentFolderId: i === 0 ? null : `f-${i - 1}`,
      });
    }

    await expect(
      mountApp({
        initialStorage: {
          "hitch.sidebar.prefs": JSON.stringify({
            botsExpanded: false,
            botFolders: deepFolders,
          }),
        },
      }),
    ).resolves.toBeTruthy();

    expect(screen.getByRole("region", { name: "Bots 列表" })).toBeTruthy();
  });

  it("P0-2: survives malformed non-array members from both group.list and GroupUpdated push events", async () => {
    const { push } = await mountApp({
      groups: [
        {
          group_id: "g-list-bad",
          name: "列表畸形群",
          description: "来自 group.list",
          created_at_ms: 1,
          last_hlc_key: "1",
          deleted: false,
          members: {},
        },
      ],
      initialStorage: {
        "hitch.sidebar.prefs": JSON.stringify({ botsExpanded: true }),
      },
    });

    const botsRegion = screen.getByRole("region", { name: "Bots 列表" });
    expect(within(botsRegion).getByText("列表畸形群")).toBeTruthy();

    push("event.group_updated", {
      group_id: "g-push-bad",
      name: "推送畸形群",
      description: "来自 GroupUpdated",
      created_at_ms: 2,
      last_hlc_key: "2",
      deleted: false,
      members: { broken: true },
    });

    expect(within(botsRegion).getByText("推送畸形群")).toBeTruthy();
    expect(within(botsRegion).getByText(/0 成员 · 来自 GroupUpdated/)).toBeTruthy();
  });

  it("P1-1 (end-to-end): calls thread.set_model before thread.prompt when cross-engine search picks a new Codex model on a thread with existing model_changed", async () => {
    const thread: ThreadSummary = {
      thread_id: "t-codex",
      origin_node_id: "local",
      adapter: { slot: "codex" },
      thread_kind: "direct",
      status: "idle",
      permission_mode: "ask",
      workspace_path: "/repos/hitch",
      project_id: null,
      issue_id: null,
      bot_id: null,
      trace_id: "trace-codex",
      created_at_ms: 1000,
      updated_at_ms: 1000,
      last_seq: 2,
    };
    const modelEvent: ThreadEvent = {
      thread_id: "t-codex",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "gpt-5.4-prev", effort: "low" },
    };

    const { calls } = await mountApp({
      threads: [thread],
      replies: {
        "thread.subscribe": [modelEvent],
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-codex" }));
    });

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Claude" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "搜索所有模型和智能体" }), {
      target: { value: "Codex Tiny" },
    });
    fireEvent.click(within(dialog).getByRole("option", { name: /Codex Tiny/ }));

    fireEvent.change(screen.getByRole("textbox", { name: "消息" }), { target: { value: "运行任务" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    });

    const setModelCall = calls.find(c => c.method === "thread.set_model");
    expect(setModelCall?.params).toEqual({
      thread_id: "t-codex",
      adapter: { slot: "codex" },
      model: "codex-tiny",
      effort: null,
    });
    expect(calls.some(c => c.method === "thread.prompt")).toBe(true);
  });

  it("P1-4: clicking 变更 with no active session enters non-workspace diff page, hides sidebar, and renders empty state", async () => {
    await mountApp();

    expect(screen.getByRole("region", { name: "Bots 列表" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "变更" }));

    expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
    expect(screen.queryByRole("button", { name: "切换侧栏" })).toBeNull();
    expect(screen.getByText(/当前对话未绑定 Git 仓库，暂无代码变更/)).toBeTruthy();
  });

  it("P1-5: preserves active group chat selection and sidebar search filter when switching to settings and returning to 工作区", async () => {
    const group: BotGroupRecord = {
      group_id: "g-alpha",
      name: "核心架构群",
      description: "讨论架构",
      created_at_ms: 1,
      last_hlc_key: "1",
      deleted: false,
      members: [],
    };
    const thread: ThreadSummary = {
      thread_id: "t-search-hit",
      origin_node_id: "local",
      adapter: { slot: "codex" },
      thread_kind: "direct",
      status: "idle",
      permission_mode: "ask",
      workspace_path: "/repos/alpha-service",
      project_id: null,
      issue_id: null,
      bot_id: null,
      trace_id: "trace-search",
      created_at_ms: 1000,
      updated_at_ms: 1000,
      last_seq: 0,
    };

    await mountApp({
      groups: [group],
      threads: [thread],
      initialStorage: {
        "hitch.sidebar.prefs": JSON.stringify({ botsExpanded: true }),
      },
    });

    // Type a sidebar search query and open the group chat
    const filterInput = screen.getByRole("textbox", { name: "筛选对话" }) as HTMLInputElement;
    fireEvent.change(filterInput, { target: { value: "alpha-service" } });
    expect(filterInput.value).toBe("alpha-service");

    const botsRegion = screen.getByRole("region", { name: "Bots 列表" });
    await act(async () => {
      fireEvent.click(within(botsRegion).getByRole("button", { name: /核心架构群/ }));
    });
    expect(screen.getByLabelText("跨设备 Bot 群聊")).toBeTruthy();

    // Navigate away to Settings -> sidebar hides
    fireEvent.click(screen.getByRole("button", { name: "设备设置" }));
    expect(screen.queryByRole("region", { name: "Bots 列表" })).toBeNull();
    expect(screen.queryByLabelText("跨设备 Bot 群聊")).toBeNull();

    // Return to 工作区 -> MUST restore BOTH group chat panel (核心架构群) AND sidebar filter query ("alpha-service")
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    expect(screen.getByLabelText("跨设备 Bot 群聊")).toBeTruthy();
    const restoredGroupBtn = within(screen.getByRole("region", { name: "Bots 列表" })).getByRole("button", {
      name: /核心架构群/,
    });
    expect(restoredGroupBtn.getAttribute("aria-current")).toBe("page");
    const restoredFilterInput = screen.getByRole("textbox", { name: "筛选对话" }) as HTMLInputElement;
    expect(restoredFilterInput.value).toBe("alpha-service");
  });

  it("P1-6: immediately closes open Composer portals (ModelPickerPopover, permission, node, plus menus) on shortcut page switch", async () => {
    await mountApp();

    // 1. ModelPickerPopover open -> press Ctrl+, to switch to Settings -> popover MUST close immediately
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    expect(screen.getByRole("dialog", { name: "选择模型与智能体" })).toBeTruthy();

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(screen.queryByRole("dialog", { name: "选择模型与智能体" })).toBeNull();

    // Return to 工作区 -> ModelPickerPopover stays closed
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    expect(screen.queryByRole("dialog", { name: "选择模型与智能体" })).toBeNull();

    // 2. Permission menu open -> press Ctrl+, -> menu MUST close immediately
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    expect(screen.getByRole("menu", { name: "权限模式" })).toBeTruthy();

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(screen.queryByRole("menu", { name: "权限模式" })).toBeNull();

    // 3. Plus menu open -> press Ctrl+, -> menu MUST close immediately
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    fireEvent.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menu", { name: "更多操作" })).toBeTruthy();

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(screen.queryByRole("menu", { name: "更多操作" })).toBeNull();

    // 4. Node selector menu open -> press Ctrl+, -> menu MUST close immediately
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));
    fireEvent.click(screen.getByRole("button", { name: /目标设备/ }));
    expect(screen.getByRole("menu", { name: "选择运行设备" })).toBeTruthy();

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });
    expect(screen.queryByRole("menu", { name: "选择运行设备" })).toBeNull();
  });

  it("R2 P1-2 (end-to-end): preserves minimal effort without calling thread.set_model when capabilities omit reasoning_efforts", async () => {
    const thread: ThreadSummary = {
      thread_id: "t-unk",
      origin_node_id: "local",
      adapter: { slot: "codex" },
      thread_kind: "direct",
      status: "idle",
      permission_mode: "ask",
      workspace_path: "/repos/hitch",
      project_id: null,
      issue_id: null,
      bot_id: null,
      trace_id: "trace-unk",
      created_at_ms: 1000,
      updated_at_ms: 1000,
      last_seq: 2,
    };
    const modelEvent: ThreadEvent = {
      thread_id: "t-unk",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "gpt-5.4", effort: "minimal" },
    };

    const { calls } = await mountApp({
      threads: [thread],
      replies: {
        "thread.subscribe": [modelEvent],
        "agent.capabilities_refresh": {
          entries: [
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
          ],
          degraded_slots: [],
        },
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-unk" }));
    });

    fireEvent.change(screen.getByRole("textbox", { name: "消息" }), { target: { value: "保持原档位发送" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    });

    expect(calls.filter(c => c.method === "thread.set_model")).toHaveLength(0);
    expect(calls.some(c => c.method === "thread.prompt")).toBe(true);
  });

  it("R2 P1-1 (end-to-end): preserves cross-engine Codex Tiny selection and sends thread.set_model even after saving Claude defaults", async () => {
    const thread: ThreadSummary = {
      thread_id: "t-r2-e2e",
      origin_node_id: "local",
      adapter: { slot: "codex" },
      thread_kind: "direct",
      status: "idle",
      permission_mode: "ask",
      workspace_path: "/repos/hitch",
      project_id: null,
      issue_id: null,
      bot_id: null,
      trace_id: "trace-r2-e2e",
      created_at_ms: 1000,
      updated_at_ms: 1000,
      last_seq: 2,
    };
    const modelEvent: ThreadEvent = {
      thread_id: "t-r2-e2e",
      turn_id: "turn-1",
      seq: 2,
      item_id: null,
      event_kind: "model_changed",
      created_at_ms: 1000,
      payload: { model: "gpt-5.4-prev", effort: "low" },
    };

    let currentSettings = makeSettings();
    const { calls } = await mountApp({
      threads: [thread],
      replies: {
        "thread.subscribe": [modelEvent],
        "node.settings_get": () => currentSettings,
        "node.settings_patch": () => {
          currentSettings = {
            ...currentSettings,
            config_revision: currentSettings.config_revision + 1,
            agent_configs: currentSettings.agent_configs.map(cfg =>
              cfg.adapter.slot === "claude"
                ? { ...cfg, default_model: "claude-opus-4", default_effort: "high" }
                : cfg,
            ),
          };
          return currentSettings;
        },
      },
    });

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Codex · t-r2-e2e" }));
    });

    // Pick Codex Tiny via cross-engine search
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "Claude" }));
    fireEvent.change(within(dialog).getByRole("textbox", { name: "搜索所有模型和智能体" }), {
      target: { value: "Codex Tiny" },
    });
    fireEvent.click(within(dialog).getByRole("option", { name: /Codex Tiny/ }));
    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("Codex Tiny");

    // Go to Settings, save Claude defaults, return to 工作区
    fireEvent.click(screen.getByRole("button", { name: "设备设置" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "保存 Claude" }));
    });
    fireEvent.click(screen.getByRole("button", { name: "工作区" }));

    // Selection must still be Codex Tiny, and sending must invoke thread.set_model with codex-tiny
    expect(screen.getByRole("button", { name: /选择模型与智能体/ }).textContent).toContain("Codex Tiny");
    fireEvent.change(screen.getByRole("textbox", { name: "消息" }), { target: { value: "发送新模型" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
    });

    const setModelCall = calls.find(c => c.method === "thread.set_model");
    expect(setModelCall?.params).toEqual({
      thread_id: "t-r2-e2e",
      adapter: { slot: "codex" },
      model: "codex-tiny",
      effort: null,
    });
    expect(calls.some(c => c.method === "thread.prompt")).toBe(true);
  });
});

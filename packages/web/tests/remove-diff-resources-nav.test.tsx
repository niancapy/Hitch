import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  DiffFile,
  NodeAgentSlotConfig,
  NodeQuotaSummary,
  NodeSettingsSnapshot,
  ThreadEvent,
  ThreadSummary,
} from "@hitch/protocol";
import { App, toWorkspaceRelativePath } from "../src/App";
import { HOME_WORKSPACE_ID, WORKSPACE_TABS_STORAGE_KEY } from "../src/workspaceTabs";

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
  default_effort: "medium",
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

function makeSettings(): NodeSettingsSnapshot {
  return {
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "MacBook-Pro",
    os_arch: "darwin-aarch64",
    daemon_version: "2.0.0",
    config_revision: 1,
    worktree_root: "/Users/dev/worktrees",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 4.5,
    daily_api_cap_usd: 15,
    builtin_pi_providers: [],
    agent_configs: [baseSlot],
    agent_probes: [],
  };
}

function makeQuota(spent: number, cooldownReason?: string): NodeQuotaSummary {
  return {
    node_id: "local",
    cooldowns: cooldownReason
      ? [{ node_id: "local", adapter: { slot: "codex" }, reason: cooldownReason, reset_at_ms: 1_900_000_000_000 }]
      : [],
    budget: {
      node_id: "local",
      utc_date: "2026-12-30",
      today_spent_usd: spent,
      daily_cap_usd: 15,
      budget_reached: spent >= 15,
      entries: [
        {
          adapter_slot: "codex",
          provider_name: "openai",
          input_tokens: 1200,
          output_tokens: 400,
          est_cost_usd: spent,
        },
      ],
    },
  };
}

const sampleDiffFiles: DiffFile[] = [
  {
    old_path: "src/alpha.ts",
    new_path: "src/alpha.ts",
    binary: false,
    hunks: [
      {
        header: "@@ -1,1 +1,1 @@",
        old_start: 1,
        old_lines: 1,
        new_start: 1,
        new_lines: 1,
        lines: [
          { kind: "deletion", old_line: 1, new_line: null, content: "const alpha = 1;" },
          { kind: "addition", old_line: null, new_line: 1, content: "const alpha = 2;" },
        ],
      },
    ],
  },
  {
    old_path: "src/beta.ts",
    new_path: "src/beta.ts",
    binary: false,
    hunks: [
      {
        header: "@@ -1,1 +1,1 @@",
        old_start: 1,
        old_lines: 1,
        new_start: 1,
        new_lines: 1,
        lines: [
          { kind: "deletion", old_line: 1, new_line: null, content: "export const beta = 'old';" },
          { kind: "addition", old_line: null, new_line: 1, content: "export const beta = 'new';" },
        ],
      },
    ],
  },
];

async function mountApp(options: {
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
    "turn.continuation_list": { continuations: [] },
    "quota.status_get": makeQuota(4.5, "429 rate limit"),
    "quota.cooldown_clear": makeQuota(4.5),
    "hosts.list": { local_node_id: "local", local_display_name: "MacBook-Pro", servers: [], ssh_targets: [] },
    "node.settings_get": makeSettings(),
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "node.agents_probe": [],
    "agent.capabilities_refresh": {
      entries: [],
      degraded_slots: [],
    } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "orchestrator.tasks_list": ({ parent_thread_id }: { parent_thread_id: string }) => ({ parent_thread_id, hold: false, tasks: [], runs: [] }),
    "thread.queue_list": { items: [] },
    "inbox.list": [],
    "workspace.diff": sampleDiffFiles,
    ...options.replies,
  };

  const calls: Array<{ method: string; params: unknown }> = [];
  let activeSocket: {
    onmessage: ((event: { data: string }) => void) | null;
    onopen: (() => void) | null;
    onclose: (() => void) | null;
  } | null = null;

  const socketFactory = () => {
    const socket = {
      readyState: 1,
      onopen: null as (() => void) | null,
      onmessage: null as ((event: { data: string }) => void) | null,
      onclose: null as (() => void) | null,
      onerror: null as (() => void) | null,
      close() {
        this.readyState = 3;
      },
      send(raw: string) {
        const request = JSON.parse(raw) as { id: string; method: string; params: unknown };
        calls.push({ method: request.method, params: request.params });
        const handler = replies[request.method];
        queueMicrotask(() => {
          try {
            const value = typeof handler === "function" ? handler(request.params) : handler;
            if (value instanceof Error) {
              socket.onmessage?.({
                data: JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: value.message } }),
              });
            } else {
              socket.onmessage?.({
                data: JSON.stringify({ jsonrpc: "2.0", id: request.id, result: value ?? null }),
              });
            }
          } catch (error) {
            socket.onmessage?.({
              data: JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
              }),
            });
          }
        });
      },
    };
    activeSocket = socket;
    queueMicrotask(() => socket.onopen?.());
    return socket as unknown as WebSocket;
  };

  const view = render(<App socketFactory={socketFactory} />);
  await act(async () => {
    await new Promise<void>(resolve => { setTimeout(resolve, 0); });
  });

  function push(method: string, params: unknown) {
    act(() => {
      activeSocket?.onmessage?.({
        data: JSON.stringify({ jsonrpc: "2.0", method, params }),
      });
    });
  }

  return { view, calls, replies, push };
}

describe("1B + 2A + 3B: Remove top-level Diff & Observability nav while keeping Studio Diff & Settings Quota", () => {
  it("renders exactly 5 rail nav items and omits 变更 & 资源与追踪 from both rail and command palette", async () => {
    const { view } = await mountApp();

    const railNav = view.container.querySelector("nav.rail")!;
    const railButtons = within(railNav as HTMLElement)
      .getAllByRole("button")
      .map(btn => btn.getAttribute("aria-label"));

    expect(railButtons).toEqual(["工作区", "审批", "工单", "网格主机", "设备设置", "切换深色"]);
    expect(screen.queryByRole("button", { name: "变更" })).toBeNull();
    expect(screen.queryByRole("button", { name: "资源与追踪" })).toBeNull();

    // Open Command Palette (Ctrl+K) and verify neither retired nav item is registered
    await act(async () => {
      fireEvent.keyDown(window, { ctrlKey: true, key: "k" });
    });
    const palette = screen.getByRole("dialog", { name: "命令面板" });
    expect(within(palette).getByText("切换到 工作区")).toBeTruthy();
    expect(within(palette).getByText("切换到 审批")).toBeTruthy();
    expect(within(palette).getByText("切换到 工单")).toBeTruthy();
    expect(within(palette).getByText("切换到 网格主机")).toBeTruthy();
    expect(within(palette).getByText("切换到 设备设置")).toBeTruthy();
    expect(within(palette).queryByText(/切换到 变更/)).toBeNull();
    expect(within(palette).queryByText(/切换到 资源与追踪/)).toBeNull();
  });

  it("routes workspace tab 查看变更 (active & background) and Timeline touched-file click into Studio Inspector Diff without 展开审阅 or 查看 Trace", async () => {
    const thread: ThreadSummary = {
      thread_id: "thr-nav-diff",
      origin_node_id: "local",
      trace_id: "tr-present-123",
      thread_kind: "direct",
      project_id: null,
      issue_id: null,
      bot_id: null,
      adapter: { slot: "codex" },
      workspace_path: "/Users/dev/repo",
      last_seq: 4,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };
    const secondThread: ThreadSummary = {
      ...thread,
      thread_id: "thr-nav-diff-2",
      trace_id: "tr-present-456",
      last_seq: 1,
    };
    const events: ThreadEvent[] = [
      {
        thread_id: thread.thread_id,
        turn_id: "turn-1",
        item_id: null,
        seq: 1,
        event_kind: "turn_started",
        payload: { has_checkpoint: true },
        created_at_ms: 1_700_000_000_000,
      },
      {
        thread_id: thread.thread_id,
        turn_id: "turn-1",
        item_id: null,
        seq: 2,
        event_kind: "user_message",
        payload: { text: "Update beta" },
        created_at_ms: 1_700_000_000_001,
      },
      {
        thread_id: thread.thread_id,
        turn_id: "turn-1",
        item_id: null,
        seq: 3,
        event_kind: "tool_call",
        payload: { tool_name: "edit_file", arguments: { path: "/Users/dev/repo/src/beta.ts" } },
        created_at_ms: 1_700_000_000_002,
      },
      {
        thread_id: thread.thread_id,
        turn_id: "turn-1",
        item_id: null,
        seq: 4,
        event_kind: "turn_completed",
        payload: { final_text: "Updated beta" },
        created_at_ms: 1_700_000_000_003,
      },
    ];

    const { calls } = await mountApp({
      threads: [thread, secondThread],
      initialStorage: {
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({
          [HOME_WORKSPACE_ID]: {
            tabs: [
              { id: thread.thread_id, kind: "chat", threadId: thread.thread_id, nodeId: "local" },
              { id: secondThread.thread_id, kind: "chat", threadId: secondThread.thread_id, nodeId: "local" },
            ],
            activeTabId: thread.thread_id,
          },
        }),
      },
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) =>
          thread_id === secondThread.thread_id
            ? [{
                thread_id: secondThread.thread_id,
                turn_id: "turn-bg-1",
                item_id: null,
                seq: 1,
                event_kind: "turn_completed",
                payload: { final_text: "Second thread done" },
                created_at_ms: 1_700_000_000_010,
              }]
            : events,
      },
    });

    // Wait for Timeline to render completed turn
    expect(await screen.findByText("Updated beta")).toBeTruthy();

    // Timeline MUST NOT render 查看 Trace even though thread.trace_id is set
    expect(screen.queryByRole("button", { name: /查看 Trace/ })).toBeNull();
    // Rollback & Handoff MUST still be available
    expect(screen.getByRole("button", { name: /回滚到此轮前/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "从此处换引擎接力" })).toBeTruthy();

    expect(screen.getByRole("button", { name: "切换检查器" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("tab", { name: /^Git 更改/ })).toBeNull();

    // 1. Clicking Timeline touched file opens Studio Inspector Diff tab and focuses src/beta.ts
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "/Users/dev/repo/src/beta.ts" }));
    });
    expect(await screen.findByLabelText("工作区变更")).toBeTruthy();
    expect(screen.getByRole("button", { name: "工作区" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("tab", { name: /^Git 更改/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "src/beta.ts" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("export const beta = 'new';")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "展开审阅" })).toBeNull();

    // 2. Collapse Inspector, then right-click workspace tab -> 查看变更 reopens Inspector Diff tab in Studio
    fireEvent.click(screen.getByRole("button", { name: "切换检查器" }));
    expect(screen.queryByRole("tab", { name: /^Git 更改/ })).toBeNull();

    const wsTab = document.querySelector(".ws-tab") as HTMLElement;
    fireEvent.contextMenu(wsTab, { clientX: 80, clientY: 40 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "查看变更" }));
    });
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Git 更改/ }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByRole("button", { name: "工作区" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("button", { name: "展开审阅" })).toBeNull();

    // 3. Collapse Inspector, then right-click background thread tab -> 查看变更 switches thread and opens Studio Inspector Diff tab
    fireEvent.click(screen.getByRole("button", { name: "切换检查器" }));
    expect(screen.queryByRole("tab", { name: /^Git 更改/ })).toBeNull();

    const wsTabs = document.querySelectorAll(".ws-tab");
    expect(wsTabs.length).toBe(2);
    fireEvent.contextMenu(wsTabs[1] as HTMLElement, { clientX: 160, clientY: 40 });
    await act(async () => {
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "查看变更" }));
    });
    await waitFor(() => expect(screen.getByRole("tab", { name: /^Git 更改/ }).getAttribute("aria-selected")).toBe("true"));
    expect(screen.getByRole("button", { name: "工作区" }).getAttribute("aria-pressed")).toBe("true");
    expect(calls).toContainEqual({
      method: "workspace.diff",
      params: { thread_id: secondThread.thread_id, turn_id: "turn-bg-1" },
    });
    expect(calls.some(c => c.method.startsWith("observability."))).toBe(false);
  });

  it("keeps Settings 配额与预算 (QuotaPanel, cooldown clear, event.quota_updated) intact without observability RPCs", async () => {
    const { calls, push } = await mountApp();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "设备设置" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "配额与预算" }));
    });

    expect(screen.getByRole("heading", { name: "每日 API 花费" })).toBeTruthy();
    expect(screen.getByText("$4.5 / $15")).toBeTruthy();
    expect(screen.getByText(/429 rate limit/)).toBeTruthy();
    expect(calls.some(c => c.method === "quota.status_get")).toBe(true);

    // Clearing cooldown invokes quota.cooldown_clear and clears cooldown badge
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "解除冷却" }));
    });
    expect(calls).toContainEqual({
      method: "quota.cooldown_clear",
      params: { target_node_id: "local", adapter: { slot: "codex" } },
    });
    expect(screen.getByText("无活跃冷却")).toBeTruthy();

    // Live event.quota_updated push updates Settings QuotaPanel
    push("event.quota_updated", makeQuota(12.5));
    expect(screen.getByText("$12.5 / $15")).toBeTruthy();
    expect(screen.getByText("预警 83%")).toBeTruthy();

    expect(calls.some(c => c.method.startsWith("observability."))).toBe(false);
  });

  it("normalizes Windows verbatim/UNC and case-insensitive roots while preserving relative file casing", () => {
    expect(
      toWorkspaceRelativePath("c:\\users\\dev\\repo\\src\\Beta.ts", "\\\\?\\C:\\Users\\dev\\repo"),
    ).toBe("src/Beta.ts");
    expect(
      toWorkspaceRelativePath("\\\\?\\C:\\Users\\dev\\repo\\src\\Beta.ts", "\\\\?\\C:\\Users\\dev\\repo\\"),
    ).toBe("src/Beta.ts");
    expect(
      toWorkspaceRelativePath("\\\\server\\share\\repo\\src\\Beta.ts", "\\\\?\\UNC\\Server\\Share\\Repo"),
    ).toBe("src/Beta.ts");
    expect(
      toWorkspaceRelativePath("/Users/dev/repo/src/Beta.ts", "/Users/dev/repo/"),
    ).toBe("src/Beta.ts");
    // POSIX roots stay case-sensitive
    expect(
      toWorkspaceRelativePath("/users/dev/repo/src/Beta.ts", "/Users/dev/repo"),
    ).toBe("/users/dev/repo/src/Beta.ts");
    expect(
      toWorkspaceRelativePath(".\\src\\Beta.ts", "\\\\?\\C:\\Users\\dev\\repo"),
    ).toBe("src/Beta.ts");
  });

  it("focuses Windows case-mismatched touched files and preserves target file when showDiff switches from non-studio page", async () => {
    const winThread: ThreadSummary = {
      thread_id: "thread-win-1",
      thread_kind: "direct",
      adapter: { slot: "codex" },
      origin_node_id: "local",
      workspace_path: "\\\\?\\C:\\Users\\dev\\repo",
      project_id: null,
      issue_id: null,
      bot_id: null,
      status: "idle",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
      trace_id: "tr-win-1",
      last_seq: 4,
      permission_mode: "ask",
    };

    const winDiffFiles: DiffFile[] = [
      sampleDiffFiles[0]!,
      {
        old_path: "src/Beta.ts",
        new_path: "src/Beta.ts",
        binary: false,
        hunks: [
          {
            header: "@@ -1,1 +1,1 @@",
            old_start: 1,
            old_lines: 1,
            new_start: 1,
            new_lines: 1,
            lines: [
              { kind: "deletion", old_line: 1, new_line: null, content: "export const Beta = 'old';" },
              { kind: "addition", old_line: null, new_line: 1, content: "export const Beta = 'new';" },
            ],
          },
        ],
      },
    ];

    const winEvents: ThreadEvent[] = [
      {
        thread_id: winThread.thread_id,
        turn_id: "turn-win-1",
        item_id: null,
        seq: 1,
        event_kind: "turn_started",
        payload: { has_checkpoint: true },
        created_at_ms: 1_700_000_000_000,
      },
      {
        thread_id: winThread.thread_id,
        turn_id: "turn-win-1",
        item_id: null,
        seq: 2,
        event_kind: "user_message",
        payload: { text: "Update Windows Beta" },
        created_at_ms: 1_700_000_000_001,
      },
      {
        thread_id: winThread.thread_id,
        turn_id: "turn-win-1",
        item_id: null,
        seq: 3,
        event_kind: "tool_call",
        payload: { tool_name: "edit_file", arguments: { path: "c:\\users\\dev\\repo\\src\\Beta.ts" } },
        created_at_ms: 1_700_000_000_002,
      },
      {
        thread_id: winThread.thread_id,
        turn_id: "turn-win-1",
        item_id: null,
        seq: 4,
        event_kind: "turn_completed",
        payload: { final_text: "Updated Windows Beta" },
        created_at_ms: 1_700_000_000_005,
      },
    ];

    await mountApp({
      threads: [winThread],
      initialStorage: {
        [WORKSPACE_TABS_STORAGE_KEY]: JSON.stringify({
          [HOME_WORKSPACE_ID]: {
            activeTabId: winThread.thread_id,
            tabs: [{ id: winThread.thread_id, kind: "chat", threadId: winThread.thread_id, nodeId: "local" }],
          },
        }),
      },
      replies: {
        "thread.subscribe": winEvents,
        "workspace.diff": winDiffFiles,
      },
    });

    expect(await screen.findByText("Updated Windows Beta")).toBeTruthy();

    // (a) Windows \\?\C:\Users\dev\repo root + lowercase c:\users\dev\repo\src\Beta.ts focuses src/Beta.ts
    expect(screen.getByRole("button", { name: "切换检查器" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("tab", { name: /^Git 更改/ })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "c:\\users\\dev\\repo\\src\\Beta.ts" }));
    });
    expect(await screen.findByLabelText("工作区变更")).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Git 更改/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "src/Beta.ts" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("export const Beta = 'new';")).toBeTruthy();

    // Switch diff selection back to src/alpha.ts, collapse inspector, and navigate away to Settings (non-studio)
    fireEvent.click(screen.getByRole("button", { name: "src/alpha.ts" }));
    expect(screen.getByRole("button", { name: "src/alpha.ts" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "切换检查器" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "设备设置" }));
    });
    expect(screen.getByRole("button", { name: "设备设置" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "工作区" }).getAttribute("aria-pressed")).toBe("false");

    // (b) Invoking showDiff(filePath) from non-studio page switches to studio and preserves src/Beta.ts
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "c:\\users\\dev\\repo\\src\\Beta.ts", hidden: true }));
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "工作区" }).getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("tab", { name: /^Git 更改/ }).getAttribute("aria-selected")).toBe("true");
      expect(screen.getByRole("button", { name: "src/Beta.ts" }).getAttribute("aria-pressed")).toBe("true");
    });
    expect(screen.getByText("export const Beta = 'new';")).toBeTruthy();
  });
});

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  BuiltinPiProvidersSnapshot,
  NodeAgentProbeStatus,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  ThreadEvent,
  ThreadSummary,
  WorkerProfile,
} from "@hitch/protocol";
import { App } from "../src/App";

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const baseSlot: NodeAgentSlotConfig = {
  adapter: { slot: "codex" },
  label: "Codex",
  enabled: true,
  binary_path: null,
  default_model: null,
  default_effort: null,
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

function makeSettings(overrides: Partial<NodeSettingsSnapshot> = {}): NodeSettingsSnapshot {
  return {
    node_id: "local",
    display_name: "Node A",
    os_arch: "windows-x86_64",
    daemon_version: "2.0.0",
    config_revision: 4,
    worktree_root: "E:/worktrees",
    enable_os_sandbox: false,
    auto_allow_command_prefixes: [],
    today_api_spent_usd: 0,
    daily_api_cap_usd: 15,
    builtin_pi_providers: [],
    agent_configs: [
      baseSlot,
      { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: false },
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
    ],
    ...overrides,
  };
}

function makeThread(overrides: Partial<ThreadSummary> & { thread_id: string }): ThreadSummary {
  return {
    origin_node_id: "local",
    trace_id: "trace-1",
    thread_kind: "direct",
    project_id: null,
    issue_id: null,
    bot_id: null,
    adapter: { slot: "codex" },
    workspace_path: "E:/repo",
    last_seq: 0,
    status: "idle",
    created_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_000_000,
    ...overrides,
  };
}

function makeEvent(
  thread_id: string,
  seq: number,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
  turn_id = "turn-1",
): ThreadEvent {
  return {
    thread_id,
    turn_id,
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 100,
  };
}

async function mountApp(options: {
  settings?: NodeSettingsSnapshot;
  threads?: ThreadSummary[];
  replies?: Record<string, unknown>;
} = {}) {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: storage.get.bind(storage), setItem: storage.set.bind(storage) });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ node_id: "local", display_name: "Node A" }),
    }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
  );

  const nodeSettings = options.settings ?? makeSettings();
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
    "arena.list": [],
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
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
    "hosts.list": { local_node_id: "local", local_display_name: "Node A", servers: [], ssh_targets: [] },
    "node.settings_get": nodeSettings,
    "node.builtin_pi_providers_get": ({ target_node_id }: { target_node_id?: string }) =>
      ({
        node_id: target_node_id ?? "local",
        config_revision: 1,
        providers: [],
      }) satisfies BuiltinPiProvidersSnapshot,
    "node.agents_probe": [],
    "agent.capabilities_refresh": { entries: [], degraded_slots: [] } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "inbox.list": [],
    "inbox.resolve_permission": null,
    "thread.cancel": null,
    "thread.unsubscribe": { unsubscribed: true },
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
      if (!(method in replies)) throw new Error("Unexpected call " + method);
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      const respond = (value: unknown) => {
        const body = value instanceof Error ? { error: { code: 409, message: value.message } } : { result: value };
        socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, ...body }) });
      };
      if (result instanceof Promise) void result.then(respond);
      else respond(result);
    },
  };

  const factory = vi.fn().mockReturnValue(socket);
  render(<App socketFactory={factory} />);
  await act(async () => socket.onopen!());

  function push(method: string, params: object) {
    act(() => socket.onmessage?.({ data: JSON.stringify({ jsonrpc: "2.0", method, params }) }));
  }

  return { calls, replies, push, socket };
}

async function clickButton(name: string | RegExp) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

describe("Item 69 Package 3 blind review fixes (web e2e)", () => {
  it("[P0-1] protects uncommitted read_only permission choice from prior auto response and reconnect thread.list so second queue_enqueue stays read_only", async () => {
    let resolveFirstPrompt!: (val: unknown) => void;
    const t1 = makeThread({ thread_id: "t-perm", permission_mode: "ask", last_seq: 2 });

    const { calls, replies, push, socket } = await mountApp({
      threads: [t1],
      replies: {
        "thread.subscribe": [
          makeEvent("t-perm", 1, "turn_started", { has_checkpoint: true }),
          makeEvent("t-perm", 2, "turn_completed", { final_text: "Ready" }),
        ],
        "thread.prompt": () => new Promise(resolve => { resolveFirstPrompt = resolve; }),
        "thread.queue_enqueue": ({ thread_id, text, frozen_config }: { thread_id: string; text: string; frozen_config: Record<string, unknown> }) => ({
          item: {
            queue_id: "q-2",
            thread_id,
            position: 0,
            text,
            frozen_config,
            attachments: [],
            status: "queued",
            created_at_ms: 1_700_000_000_500,
          },
        }),
      },
    });

    await clickButton("Codex · t-perm");
    expect((screen.getByLabelText("权限模式") as HTMLSelectElement).value).toBe("ask");

    // 1. User selects auto and sends msg 1 (remains in flight)
    fireEvent.change(screen.getByLabelText("权限模式"), { target: { value: "auto" } });
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "First auto task" } });
    await clickButton("发送");

    // 2. While msg 1 is in flight, user switches dropdown to read_only for next queued msg
    fireEvent.change(screen.getByLabelText("权限模式"), { target: { value: "read_only" } });
    expect((screen.getByLabelText("权限模式") as HTMLSelectElement).value).toBe("read_only");

    // 3. Msg 1's auto prompt resolves -> updates thread summary permission_mode to "auto"
    await act(async () => {
      resolveFirstPrompt("turn-2");
    });
    push("event.thread_event", {
      event: makeEvent("t-perm", 3, "turn_started", { has_checkpoint: true }, "turn-2"),
    });

    // Dropdown MUST still be read_only (NOT silently overwritten to auto!)
    expect((screen.getByLabelText("权限模式") as HTMLSelectElement).value).toBe("read_only");

    // 4. Enqueue second message -> frozen_config.permission_mode MUST be read_only!
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Second read_only task" } });
    await clickButton(/加入队列/);

    expect(calls).toContainEqual({
      method: "thread.queue_enqueue",
      params: expect.objectContaining({
        thread_id: "t-perm",
        text: "Second read_only task",
        frozen_config: expect.objectContaining({ permission_mode: "read_only" }),
      }),
    });

    // 5. Reconnect thread.list brings back auto -> uncommitted read_only selection MUST survive!
    vi.useFakeTimers();
    replies["thread.list"] = [{ ...t1, permission_mode: "auto", last_seq: 3, status: "running" }];
    replies["thread.subscribe"] = [];
    await act(async () => { socket.onclose!(); });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect((screen.getByLabelText("权限模式") as HTMLSelectElement).value).toBe("read_only");
  });

  it("[P0-2] existing thread always explicitly sends chosen permission_mode even after ask -> auto(fail) -> ask retry", async () => {
    const t1 = makeThread({ thread_id: "t-retry", permission_mode: "ask", last_seq: 2 });
    let attempt = 0;

    const { calls } = await mountApp({
      threads: [t1],
      replies: {
        "thread.subscribe": [
          makeEvent("t-retry", 1, "turn_started", { has_checkpoint: true }),
          makeEvent("t-retry", 2, "turn_completed", { final_text: "Ready" }),
        ],
        "thread.prompt": () => {
          attempt += 1;
          if (attempt === 1) return new Error("endpoint failed after persisting auto");
          return "turn-retry-ok";
        },
      },
    });

    await clickButton("Codex · t-retry");
    expect((screen.getByLabelText("权限模式") as HTMLSelectElement).value).toBe("ask");

    // 1. Switch to auto and fail (simulating backend persisting auto before endpoint failure)
    fireEvent.change(screen.getByLabelText("权限模式"), { target: { value: "auto" } });
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Risky run" } });
    await clickButton("发送");
    expect(screen.getByRole("alert").textContent).toContain("endpoint failed");

    // 2. Switch back to ask and retry -> MUST explicitly carry permission_mode: "ask"
    fireEvent.change(screen.getByLabelText("权限模式"), { target: { value: "ask" } });
    await clickButton("发送");

    const promptCalls = calls.filter(c => c.method === "thread.prompt");
    expect(promptCalls).toHaveLength(2);
    expect(promptCalls[0]!.params).toEqual({
      thread_id: "t-retry",
      text: "Risky run",
      permission_mode: "auto",
    });
    expect(promptCalls[1]!.params).toEqual({
      thread_id: "t-retry",
      text: "Risky run",
      permission_mode: "ask",
    });
  });

  it("[P0-3] cross-node empty-engine CTA opens Node B settings and onboarding patch never corrupts Node A settings/providers", async () => {
    const nodeA = makeSettings({ node_id: "local", display_name: "Node A", config_revision: 4 });
    const nodeBEmpty = makeSettings({
      node_id: "remote-b",
      display_name: "Node B",
      config_revision: 10,
      agent_configs: nodeA.agent_configs.map(s => ({ ...s, enabled: false })),
      agent_probes: [
        {
          adapter: { slot: "codex" },
          enabled: false,
          binary_found: true,
          resolved_path: "/usr/bin/codex",
          version: "0.180.0",
          auth_state: "ready",
          quota_state: { state: "healthy" },
          detail_note: null,
        },
      ],
    });
    const providersA: BuiltinPiProvidersSnapshot = {
      node_id: "local",
      config_revision: 2,
      providers: [
        {
          name: "openai",
          api: "openai-completions",
          base_url: "https://api.openai.com/v1",
          models: ["gpt-5"],
          has_api_key: true,
        },
      ],
    };
    const providersB: BuiltinPiProvidersSnapshot = {
      node_id: "remote-b",
      config_revision: 7,
      providers: [
        {
          name: "anthropic",
          api: "anthropic-messages",
          base_url: "https://api.anthropic.com",
          models: ["claude-sonnet-4"],
          has_api_key: true,
        },
      ],
    };

    const { calls } = await mountApp({
      settings: nodeA,
      replies: {
        "hosts.list": {
          local_node_id: "local",
          local_display_name: "Node A",
          servers: [
            {
              node_id: "remote-b",
              alias: "Node B",
              online: true,
              latency_ms: 12,
              daemon_version: "2.0.0",
              enabled_agents: [],
            },
          ],
          ssh_targets: [],
        },
        "node.settings_get": ({ target_node_id }: { target_node_id: string }) =>
          target_node_id === "remote-b" ? nodeBEmpty : nodeA,
        "node.builtin_pi_providers_get": ({ target_node_id }: { target_node_id: string }) =>
          target_node_id === "remote-b" ? providersB : providersA,
        "node.settings_patch": ({ target_node_id }: { target_node_id: string }) =>
          target_node_id === "remote-b"
            ? {
                ...nodeBEmpty,
                config_revision: 11,
                agent_configs: nodeBEmpty.agent_configs.map(s =>
                  s.adapter.slot === "codex" ? { ...s, enabled: true } : s,
                ),
              }
            : nodeA,
      },
    });

    // Switch Studio Composer target node from Node A -> Node B (empty engines)
    await act(async () => {
      fireEvent.change(screen.getByLabelText("目标设备"), { target: { value: "remote-b" } });
    });

    // 1. Clicking Composer empty-engine CTA MUST open Node B settings (NOT Node A!)
    await clickButton(/前往启用引擎/);
    const settingsPage = document.querySelector(".settings-page") as HTMLElement;
    expect(within(settingsPage).getByRole("heading", { name: "Node B" })).toBeTruthy();
    expect(within(settingsPage).getByDisplayValue("https://api.anthropic.com")).toBeTruthy();

    // Switch back to Settings Node A, then back to Studio (still on Node B)
    await act(async () => {
      fireEvent.click(within(screen.getByRole("navigation", { name: "设置设备" })).getByRole("button", { name: /Node A/ }));
    });
    expect(within(settingsPage).getByRole("heading", { name: "Node A" })).toBeTruthy();
    await clickButton("对话");

    // 2. Click Welcome one-click enable on Node B while settingsId is still Node A
    const enableDetected = await screen.findByRole("button", { name: /一键启用检测到的引擎/ });
    await act(async () => { fireEvent.click(enableDetected); });

    // Open Settings via nav rail -> MUST still show Node A with Node A's providers (NEVER Node B title + Node A providers!)
    await clickButton("设备设置");
    const settingsAfter = document.querySelector(".settings-page") as HTMLElement;
    expect(within(settingsAfter).getByRole("heading", { name: "Node A" })).toBeTruthy();
    expect(within(settingsAfter).getByDisplayValue("https://api.openai.com/v1")).toBeTruthy();
    expect(calls).toContainEqual({
      method: "node.settings_patch",
      params: expect.objectContaining({ target_node_id: "remote-b" }),
    });
  });

  it("[P1-1] shares in-flight auto-probe by (nodeId, revision), cleans loading after page switch, exposes errors, and allows re-trigger", async () => {
    let probeCallCount = 0;
    let resolveProbe1!: (val: unknown) => void;
    let resolveProbe2!: (val: unknown) => void;

    const { calls } = await mountApp({
      settings: makeSettings({ agent_probes: [] }),
      replies: {
        "node.agents_probe": () => {
          probeCallCount += 1;
          if (probeCallCount === 1) return new Promise(resolve => { resolveProbe1 = resolve; });
          if (probeCallCount === 2) return new Promise(resolve => { resolveProbe2 = resolve; });
          return [
            {
              adapter: { slot: "codex" },
              enabled: true,
              binary_found: true,
              resolved_path: "C:/npm/codex.cmd",
              version: "0.180.0",
              auth_state: "ready",
              quota_state: { state: "healthy" },
              detail_note: null,
            } satisfies NodeAgentProbeStatus,
          ];
        },
      },
    });

    // Open Settings -> starts auto-probe #1
    await clickButton("设备设置");
    expect(calls.filter(c => c.method === "node.agents_probe")).toHaveLength(1);
    expect(screen.getAllByText(/正在探测本机引擎状态/).length).toBeGreaterThan(0);

    // Switch away to Studio and back to Settings while probe #1 is STILL in flight -> MUST share same request!
    await clickButton("对话");
    await clickButton("设备设置");
    expect(calls.filter(c => c.method === "node.agents_probe")).toHaveLength(1);

    // Switch away BEFORE probe #1 rejects
    await clickButton("对话");
    await act(async () => {
      resolveProbe1(new Error("probe daemon timeout"));
    });

    // Error MUST NOT be swallowed!
    expect(screen.getByRole("alert").textContent).toContain("probe daemon timeout");

    // Return to Settings -> MUST NOT be permanently stuck spinning!
    await clickButton("设备设置");
    expect(screen.queryByText(/正在探测本机引擎状态/)).toBeNull();

    // User can re-trigger probe manually and it succeeds cleanly
    await clickButton("重新探测");
    expect(calls.filter(c => c.method === "node.agents_probe")).toHaveLength(2);
    await act(async () => {
      resolveProbe2([
        {
          adapter: { slot: "codex" },
          enabled: true,
          binary_found: true,
          resolved_path: "C:/npm/codex.cmd",
          version: "0.180.0",
          auth_state: "ready",
          quota_state: { state: "healthy" },
          detail_note: null,
        } satisfies NodeAgentProbeStatus,
      ]);
    });
    expect(screen.queryByText(/正在探测本机引擎状态/)).toBeNull();
    expect(screen.getByText(/0\.180\.0/)).toBeTruthy();
  });

  it("[P1-2] enabling or updating engine config automatically refreshes agent capabilities cache for Composer models", async () => {
    let capCalls = 0;
    const initialSettings = makeSettings({
      agent_configs: [
        { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: false },
        { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: false },
      ],
    });
    const patchedSettings: NodeSettingsSnapshot = {
      ...initialSettings,
      config_revision: 5,
      agent_configs: [
        { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true },
        { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: false },
      ],
    };

    const { calls } = await mountApp({
      settings: initialSettings,
      replies: {
        "agent.capabilities_refresh": () => {
          capCalls += 1;
          if (capCalls === 1) {
            return { entries: [], degraded_slots: [] } satisfies AgentCapabilitiesRefreshResult;
          }
          return {
            entries: [
              {
                adapter_slot: "codex",
                capability_source_version: "0.180.0",
                models: ["gpt-5.3-codex", "o4-mini"],
                modes: ["ask", "auto", "read_only"],
                has_model_select: true,
                authority: "authoritative",
                stale_reason: null,
                probed_at_ms: 1_700_000_000_000,
              },
            ],
            degraded_slots: [],
          } satisfies AgentCapabilitiesRefreshResult;
        },
        "node.settings_patch": patchedSettings,
      },
    });

    // Initially capabilities was cached as empty
    expect(calls.filter(c => c.method === "agent.capabilities_refresh")).toHaveLength(1);

    // Go to Settings and enable Codex
    await clickButton("设备设置");
    await act(async () => {
      fireEvent.click(screen.getByRole("switch", { name: "Codex" }));
    });

    // Must trigger a fresh agent.capabilities_refresh after enabling!
    expect(calls.filter(c => c.method === "agent.capabilities_refresh").length).toBeGreaterThanOrEqual(2);

    // Go back to Studio -> Composer #models datalist immediately has gpt-5.3-codex!
    await clickButton("对话");
    const modelOptions = Array.from(document.querySelectorAll("#models option")).map(el => el.getAttribute("value"));
    expect(modelOptions).toContain("gpt-5.3-codex");
  });

  it("[P1-3] clears new-draft workspace_path by draft version after thread.create succeeds without wiping newer edits", async () => {
    let createCount = 0;
    const { calls } = await mountApp({
      replies: {
        "thread.create": ({ workspace_path }: { workspace_path?: string }) => {
          createCount += 1;
          return makeThread({
            thread_id: `t-created-${createCount}`,
            workspace_path: workspace_path ?? "E:/default",
            permission_mode: "ask",
          });
        },
        "thread.subscribe": [],
        "thread.prompt": "turn-1",
      },
    });

    // 1. Set workspace path on blank draft
    await clickButton(/工作目录/);
    fireEvent.change(screen.getByLabelText("工作目录路径"), { target: { value: "E:/repo-one" } });
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "First project" } });
    await clickButton("发送");

    expect(calls).toContainEqual({
      method: "thread.create",
      params: expect.objectContaining({ workspace_path: "E:/repo-one" }),
    });

    // 2. Start a new draft -> workspace_path MUST have been cleared!
    await clickButton("新建对话");
    expect(screen.getByRole("button", { name: "选择工作目录" })).toBeTruthy();

    // 3. Send second new thread without choosing workspace -> must NOT reuse E:/repo-one!
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Second project" } });
    await clickButton("发送");

    const createCalls = calls.filter(c => c.method === "thread.create");
    expect(createCalls).toHaveLength(2);
    expect((createCalls[1]!.params as Record<string, unknown>).workspace_path).toBeUndefined();
  });

  it("[P1-4] changing effort without typing model resolves default model and calls thread.set_model instead of silently dropping effort", async () => {
    const { calls } = await mountApp({
      replies: {
        "agent.capabilities_refresh": {
          entries: [
            {
              adapter_slot: "codex",
              capability_source_version: "0.180.0",
              models: ["gpt-5.3-codex", "o4-mini"],
              modes: ["ask", "auto", "read_only"],
              has_model_select: true,
              authority: "authoritative",
              stale_reason: null,
              probed_at_ms: 1_700_000_000_000,
            },
          ],
          degraded_slots: [],
        } satisfies AgentCapabilitiesRefreshResult,
        "thread.create": makeThread({ thread_id: "t-effort", permission_mode: "ask" }),
        "thread.subscribe": [],
        "thread.set_model": makeThread({ thread_id: "t-effort", permission_mode: "ask" }),
        "thread.prompt": "turn-1",
      },
    });

    fireEvent.change(screen.getByLabelText("推理档位"), { target: { value: "high" } });
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Think deeply" } });
    await clickButton("发送");

    expect(calls).toContainEqual({
      method: "thread.set_model",
      params: {
        thread_id: "t-effort",
        adapter: { slot: "codex" },
        model: "gpt-5.3-codex",
        effort: "high",
      },
    });
  });

  it("[P1-5] removes remaining raw builtin_pi and system_pi strings from sidebar thread titles and HandoffDialog", async () => {
    const tBuiltin = makeThread({ thread_id: "b1111111", adapter: { slot: "builtin_pi" } });
    const tSystem = makeThread({ thread_id: "s2222222", adapter: { slot: "system_pi" } });
    const profiles: WorkerProfile[] = [
      {
        profile_id: "prof-b",
        name: "Coder",
        description: "",
        primary_adapter: { slot: "builtin_pi" },
        default_node_id: "local",
        default_model: null,
        default_effort: null,
        system_prompt_prefix: null,
        fallback_chain: [],
        max_turn_budget_usd: null,
        updated_at_ms: 1,
      },
      {
        profile_id: "prof-s",
        name: "Runner",
        description: "",
        primary_adapter: { slot: "system_pi" },
        default_node_id: "local",
        default_model: null,
        default_effort: null,
        system_prompt_prefix: null,
        fallback_chain: [],
        max_turn_budget_usd: null,
        updated_at_ms: 2,
      },
    ];

    await mountApp({
      threads: [tBuiltin, tSystem],
      replies: {
        "profile.list": profiles,
        "thread.subscribe": [],
      },
    });

    expect(screen.getByRole("button", { name: "Hitch Agent · b1111111" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pi · s2222222" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("builtin_pi");
    expect(document.body.textContent).not.toContain("system_pi");

    await clickButton("Hitch Agent · b1111111");
    await clickButton("换引擎接力");
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Coder · Hitch Agent");
    expect(dialog.textContent).toContain("Runner · Pi");
    expect(dialog.textContent).not.toContain("builtin_pi");
    expect(dialog.textContent).not.toContain("system_pi");
  });
});

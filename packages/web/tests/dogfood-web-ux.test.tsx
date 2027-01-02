import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  NodeAgentProbeStatus,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  PermissionRequest,
  ThreadEvent,
  ThreadSummary,
} from "@hitch/protocol";
import { App } from "../src/App";
import { openNewChatDraft, openThreadInWorkspace } from "./testHelpers";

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
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "DevHost",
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
    agent_probes: [],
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
      json: async () => ({ node_id: "local", display_name: "DevHost" }),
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
    "project.list": [],
    "mount.list": [],
    "board.issue_list": [],
    "board.comment_list": [],
    "mesh.list_artifacts": [],
    "group.list": [],
    "bot.list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "orchestrator.tasks_list": ({ parent_thread_id }: { parent_thread_id: string }) => ({ parent_thread_id, hold: false, tasks: [], runs: [] }),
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
    "hosts.list": { local_node_id: "local", local_display_name: "DevHost", servers: [], ssh_targets: [] },
    "node.settings_get": nodeSettings,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "node.agents_probe": [],
    "agent.capabilities_refresh": { entries: [], degraded_slots: [] } satisfies AgentCapabilitiesRefreshResult,
    "thread.list": options.threads ?? [],
    "inbox.list": [],
    "inbox.list_proposals": [],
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

  openNewChatDraft();
  await act(async () => {
    await Promise.resolve();
  });
  return { calls, replies, push, socket };
}

async function clickButton(name: string | RegExp) {
  if (typeof name === "string" && name.startsWith("Codex · ")) {
    openThreadInWorkspace(name);
    await act(async () => {});
    return;
  }
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

describe("Item 69 Package 3 (dogfood-web-ux) end-to-end web flows", () => {
  it("P0-4: syncs existing thread permission_mode (default ask) and sends updated permission_mode in thread.prompt", async () => {
    const tAsk = makeThread({ thread_id: "t-ask", permission_mode: "ask", last_seq: 2 });
    const tLegacy = makeThread({ thread_id: "t-legacy", last_seq: 2 }); // omitted -> default ask

    const { calls, push } = await mountApp({
      threads: [tAsk, tLegacy],
      replies: {
        "thread.subscribe": ({ thread_id }: { thread_id: string }) => [
          makeEvent(thread_id, 1, "turn_started", { has_checkpoint: true }),
          makeEvent(thread_id, 2, "turn_completed", { final_text: "Ready" }),
        ],
        "thread.prompt": "turn-2",
      },
    });

    // Open ask thread -> Composer reflects "ask"
    await clickButton("Codex · t-ask");
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("ask");

    // Switch permission popover to full_access and send -> thread.prompt MUST carry permission_mode: "full_access"
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /完全访问/ }));
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Run safely" } });
    await clickButton("发送");

    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t-ask", text: "Run safely", permission_mode: "full_access" },
    });

    // Complete turn-2 so thread returns to idle
    push("event.thread_event", { event: makeEvent("t-ask", 3, "turn_completed", { final_text: "Safe done" }, "turn-2") });

    // Switch to legacy thread without permission_mode -> Composer defaults to "ask"
    await clickButton("Codex · t-legacy");
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("ask");

    // Switch back to t-ask -> cached summary was updated to "full_access"
    await clickButton("Codex · t-ask");
    expect(screen.getByRole("button", { name: /权限模式/ }).getAttribute("data-permission-mode")).toBe("full_access");

    // Switch to auto and send -> thread.prompt carries permission_mode: "auto"
    fireEvent.click(screen.getByRole("button", { name: /权限模式/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "权限模式" })).getByRole("menuitemradio", { name: /帮我批准/ }));
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Proceed auto" } });
    await clickButton("发送");
    expect(calls).toContainEqual({
      method: "thread.prompt",
      params: { thread_id: "t-ask", text: "Proceed auto", permission_mode: "auto" },
    });
  });

  it("P0-1: empty enabled engines offers one-click enable on Welcome and clickable 前往启用引擎 in Composer", async () => {
    const allDisabled = makeSettings({
      agent_configs: makeSettings().agent_configs.map(slot => ({ ...slot, enabled: false })),
      agent_probes: [],
    });
    const probes: NodeAgentProbeStatus[] = [
      {
        adapter: { slot: "codex" },
        enabled: false,
        binary_found: true,
        resolved_path: "C:/npm/codex.cmd",
        version: null,
        auth_state: "unknown",
        quota_state: { state: "healthy" },
        detail_note: null,
      },
      {
        adapter: { slot: "system_pi" },
        enabled: false,
        binary_found: true,
        resolved_path: "C:/npm/pi.cmd",
        version: null,
        auth_state: "ready",
        quota_state: { state: "healthy" },
        detail_note: null,
      },
    ];
    const enabledAfterPatch: NodeSettingsSnapshot = {
      ...allDisabled,
      config_revision: 5,
      agent_configs: allDisabled.agent_configs.map(slot =>
        slot.adapter.slot === "codex" || slot.adapter.slot === "system_pi"
          ? { ...slot, enabled: true }
          : slot,
      ),
      agent_probes: probes.map(p => ({ ...p, enabled: true })),
    };

    const { calls } = await mountApp({
      settings: allDisabled,
      replies: {
        "node.agents_probe": probes,
        "node.settings_patch": enabledAfterPatch,
      },
    });

    // Composer has clickable 前往启用引擎 CTA
    expect(screen.getByRole("button", { name: /前往启用引擎/ })).toBeTruthy();

    // Welcome onboarding card detects Codex & Pi and offers one-click enable
    const oneClick = await screen.findByRole("button", { name: /一键启用检测到的引擎/ });
    await act(async () => {
      fireEvent.click(oneClick);
    });

    expect(calls).toContainEqual({
      method: "node.settings_patch",
      params: {
        target_node_id: "local",
        expected_revision: 4,
        patch: {
          agent_configs: [
            { adapter: { slot: "codex" }, enabled: true },
            { adapter: { slot: "system_pi" }, enabled: true },
          ],
        },
      },
    });
  });

  it("P1-2: opening Settings auto-triggers node.agents_probe when probes are empty and renders de-technicalized names", async () => {
    const probes: NodeAgentProbeStatus[] = [
      {
        adapter: { slot: "builtin_pi" },
        enabled: true,
        binary_found: false,
        resolved_path: null,
        version: null,
        auth_state: { missing_credentials: { hint: "Configure the Hitch Agent provider in Settings" } },
        quota_state: { state: "healthy" },
        detail_note: "Install Hitch Agent and configure its provider in Settings",
      },
      {
        adapter: { slot: "system_pi" },
        enabled: true,
        binary_found: true,
        resolved_path: "C:/npm/pi.cmd",
        version: "1.11.0",
        auth_state: "ready",
        quota_state: { state: "healthy" },
        detail_note: "Detected 4 local skills in ~/.pi/agent/skills",
      },
    ];

    const { calls } = await mountApp({
      settings: makeSettings({ agent_probes: [] }),
      replies: { "node.agents_probe": probes },
    });

    await clickButton("设备设置");

    expect(calls).toContainEqual({
      method: "node.agents_probe",
      params: { target_node_id: "local" },
    });

    const settingsPage = document.querySelector(".settings-page") as HTMLElement;
    expect(settingsPage.textContent).toContain("Hitch Agent");
    expect(settingsPage.textContent).toContain("Hitch Agent 模型供应商");
    expect(settingsPage.textContent).not.toContain("BuiltinPi");
    expect(settingsPage.textContent).not.toContain("SystemPi");
    expect(settingsPage.textContent).not.toContain("内置");
    expect(settingsPage.textContent).not.toContain("设备原生");
    expect(settingsPage.textContent).toContain("就绪");
    expect(settingsPage.textContent).toContain("健康");
    expect(settingsPage.textContent).not.toContain(".pi/agent");
  });

  it("P1-1 & P1-7: Composer workspace capsule passes workspace_path to thread.create, wires capability models, and allows effort without model", async () => {
    const { calls } = await mountApp({
      replies: {
        "project.list": [
          {
            project_id: "proj-1",
            name: "Hitch",
            conventions_path: null,
            max_auto_cycles: 3,
            verify_commands: [],
            mount_count: 1,
            active_issue_count: 0,
            last_hlc_key: "1",
          },
        ],
        "mount.list": [
          {
            mount_id: "m-1",
            project_id: "proj-1",
            node_id: "local",
            local_path: "E:/WorkSpace/Hitch",
            role: "primary",
            strategy: { kind: "worktree" },
            deleted: false,
            last_hlc_key: "1",
          },
        ],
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
        },
        "thread.create": makeThread({ thread_id: "t-bound", workspace_path: "E:/WorkSpace/Hitch", permission_mode: "ask" }),
        "thread.subscribe": [],
        "thread.set_model": makeThread({ thread_id: "t-bound", workspace_path: "E:/WorkSpace/Hitch", permission_mode: "ask" }),
        "thread.prompt": "turn-1",
      },
    });

    // Capability models wired into Orca model picker for codex
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const picker = screen.getByRole("dialog", { name: "选择模型与智能体" });
    expect(within(picker).getByRole("option", { name: /gpt-5\.3-codex/ })).toBeTruthy();

    // Change effort without picking explicit model -> must NOT block submission
    fireEvent.click(within(picker).getByRole("button", { name: "推理强度：高" }));
    fireEvent.keyDown(window, { key: "Escape" });

    // Select workspace directory from known project mount
    await clickButton(/选择工作目录/);
    await clickButton(/Hitch.*E:\/WorkSpace\/Hitch/);

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "Inspect repo" } });
    await clickButton("发送");

    expect(calls).toContainEqual({
      method: "thread.create",
      params: expect.objectContaining({
        target_node_id: "local",
        workspace_path: "E:/WorkSpace/Hitch",
      }),
    });
    expect(calls).toContainEqual({
      method: "thread.set_model",
      params: {
        thread_id: "t-bound",
        adapter: { slot: "codex" },
        model: "gpt-5.3-codex",
        effort: "high",
      },
    });
  });

  it("P2-1: reconnect after WS drop resumes once from lastSeq without redundant after_seq: 0 subscribe", async () => {
    vi.useFakeTimers();
    const t1 = makeThread({ thread_id: "t-reconn", last_seq: 5, permission_mode: "ask" });
    const initialEvents: ThreadEvent[] = [
      makeEvent("t-reconn", 1, "turn_started", { has_checkpoint: true }),
      makeEvent("t-reconn", 2, "user_message", { text: "Hello" }),
      makeEvent("t-reconn", 5, "turn_completed", { final_text: "World" }),
    ];

    const { calls, socket } = await mountApp({
      threads: [t1],
      replies: {
        "thread.subscribe": ({ after_seq }: { thread_id: string; after_seq: number }) =>
          initialEvents.filter(e => e.seq > after_seq),
      },
    });

    await clickButton("Codex · t-reconn");
    expect(screen.getByText("World")).toBeTruthy();

    const subCallsBeforeDrop = calls.filter(c => c.method === "thread.subscribe").length;
    const unsubCallsBeforeDrop = calls.filter(c => c.method === "thread.unsubscribe").length;

    await act(async () => {
      socket.onclose!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
      socket.onopen!();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });

    const reconnectSubs = calls.filter(c => c.method === "thread.subscribe").slice(subCallsBeforeDrop);
    const reconnectUnsubs = calls.filter(c => c.method === "thread.unsubscribe").slice(unsubCallsBeforeDrop);
    expect(reconnectSubs).toEqual([{ method: "thread.subscribe", params: { thread_id: "t-reconn", after_seq: 5 } }]);
    expect(reconnectUnsubs).toHaveLength(0);
  });

  it("P1-5 & P1-6: renders structured approval bar with Stdio ACP audit note inside active thread", async () => {
    const t1 = makeThread({ thread_id: "t-appr", adapter: { slot: "codex" }, permission_mode: "ask", last_seq: 2 });
    const pendingReq: PermissionRequest = {
      request_id: "perm-json",
      node_id: "local",
      thread_id: "t-appr",
      turn_id: "turn-1",
      tool_name: "execute",
      summary: JSON.stringify({ command: "git diff --stat", explanation: "Check modified files" }),
      options: ["allow_once", "reject_once"],
      created_at_ms: 1_700_000_000_000,
    };

    await mountApp({
      threads: [t1],
      replies: {
        "inbox.list": [pendingReq],
        "thread.subscribe": [
          makeEvent("t-appr", 1, "turn_started", { has_checkpoint: false }),
          makeEvent("t-appr", 2, "user_message", { text: "Diff please" }),
        ],
      },
    });

    await clickButton("Codex · t-appr");
    const region = screen.getByRole("region", { name: "当前会话待审批" });
    expect(within(region).getByText("$ git diff --stat")).toBeTruthy();
    expect(within(region).getByText("查看原始参数")).toBeTruthy();
    expect(within(region).getByText("拒绝理由会记入时间线审计")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /回滚到此轮前/ })).toBeNull();
  });
});

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CachedAgentCapability,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  PermissionRequest,
} from "@hitch/protocol";
import { App } from "../src/App";
import { openNewChatDraft, openThreadInWorkspace } from "./testHelpers";

const baseSlot: Omit<NodeAgentSlotConfig, "adapter" | "label" | "enabled"> = {
  binary_path: null,
  default_provider: null,
  default_model: null,
  default_effort: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

const ompCapabilities: CachedAgentCapability[] = [
  {
    adapter_slot: "codex",
    capability_source_version: "0.180.0",
    models: ["gpt-5.4"],
    model_info: [
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        source: "acp",
        reasoning_efforts: ["low", "high"],
        default_effort: "high",
        context_window: 200_000,
      },
    ],
    default_model: "gpt-5.4",
    reasoning_efforts: ["low", "high"],
    default_effort: "high",
    modes: [],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1_700_000_000_000,
  },
  {
    adapter_slot: "omp",
    capability_source_version: "19.9.0",
    models: ["lab/omp-default", "lab/omp-pro"],
    model_info: [
      {
        id: "lab/omp-default",
        label: "OMP Default",
        source: "acp",
        description: "Balanced",
        reasoning_efforts: ["low", "high"],
        default_effort: "high",
        context_window: 200_000,
      },
      {
        id: "lab/omp-pro",
        label: "OMP Pro",
        source: "acp",
        description: "Extended thinking",
        reasoning_efforts: ["low", "high", "xhigh"],
        default_effort: "high",
        context_window: 1_000_000,
      },
    ],
    default_model: "lab/omp-default",
    reasoning_efforts: ["low", "high"],
    default_effort: "high",
    modes: ["ask", "auto", "full_access"],
    has_model_select: true,
    authority: "authoritative",
    stale_reason: null,
    probed_at_ms: 1_700_000_000_000,
  },
];

const snapshot: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "local",
  display_name: "Local Mac",
  os_arch: "darwin-arm64",
  daemon_version: "0.2.0",
  config_revision: 4,
  worktree_root: "/tmp/hitch",
  enable_os_sandbox: false,
  auto_allow_command_prefixes: [],
  today_api_spent_usd: 0,
  daily_api_cap_usd: 15,
  builtin_pi_providers: [],
  agent_configs: [
    { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true },
    { ...baseSlot, adapter: { slot: "omp" }, label: "OMP", enabled: true },
  ],
  agent_probes: [
    {
      adapter: { slot: "codex" },
      enabled: true,
      binary_found: true,
      resolved_path: "/usr/local/bin/codex",
      version: "0.180.0",
      auth_state: "ready",
      quota_state: { state: "healthy" },
      detail_note: null,
    },
    {
      adapter: { slot: "omp" },
      enabled: true,
      binary_found: true,
      resolved_path: "/usr/local/bin/omp",
      version: "19.9.0",
      auth_state: "unknown",
      quota_state: { state: "healthy" },
      detail_note: "OMP 登录状态未确认，请运行 omp login 核实",
    },
  ],
};

const ompPermissionRequest: PermissionRequest = {
  request_id: "omp-req-1",
  node_id: "local",
  thread_id: "omp-thread-1",
  turn_id: "turn-1",
  tool_name: "Edit",
  summary: JSON.stringify({ file_path: "/tmp/hitch/app.ts" }),
  options: ["allow_once", "reject_once"],
  created_at_ms: 1_700_000_000_000,
};

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.head.innerHTML = "";
});

async function mountApp() {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: storage.get.bind(storage),
    setItem: storage.set.bind(storage),
    removeItem: storage.delete.bind(storage),
  });
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ node_id: "local", display_name: "Local Mac" }),
    }),
  );
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () =>
    Object.assign(new EventTarget(), { matches: false, addListener: vi.fn(), removeListener: vi.fn() }),
  );

  const calls: { method: string; params: unknown }[] = [];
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
    "bot.binding_list": [],
    "takeover.list": [],
    "turn.continuation_list": { continuations: [] },
    "thread.queue_list": ({ thread_id }: { thread_id: string }) => ({ thread_id, items: [] }),
    "quota.status_get": ({ target_node_id }: { target_node_id: string }) => ({
      node_id: target_node_id,
      cooldowns: [],
      budget: {
        node_id: target_node_id,
        utc_date: "2026-12-30",
        today_spent_usd: 0,
        daily_cap_usd: 15,
        budget_reached: false,
        entries: [],
      },
    }),
    "hosts.list": { local_node_id: "local", local_display_name: "Local Mac", servers: [], ssh_targets: [] },
    "node.settings_get": snapshot,
    "node.builtin_pi_providers_get": { node_id: "local", config_revision: 1, providers: [] },
    "node.agents_probe": snapshot.agent_probes,
    "agent.capabilities_refresh": { entries: ompCapabilities, degraded_slots: [] },
    "thread.list": [
      {
        thread_id: "omp-thread-1",
        adapter: { slot: "omp" },
        origin_node_id: "local",
        workspace_path: "/tmp/hitch",
        status: "running",
      },
    ],
    "thread.subscribe": [],
    "thread.unsubscribe": { unsubscribed: true },
    "thread.create": (params: { adapter: { slot: string } }) => ({
      thread_id: "omp-thread-new",
      adapter: params.adapter,
      origin_node_id: "local",
      workspace_path: "/tmp/hitch",
    }),
    "thread.set_model": (params: { thread_id: string; adapter: { slot: string } }) => ({
      thread_id: params.thread_id,
      adapter: params.adapter,
      origin_node_id: "local",
      workspace_path: "/tmp/hitch",
    }),
    "thread.prompt": { turn_id: "turn-new" },
    "inbox.list": [ompPermissionRequest],
    "inbox.list_proposals": [],
    "inbox.resolve_permission": null,
  };

  const socket = {
    onmessage: null as null | ((message: { data: string }) => void),
    onopen: null as null | (() => void),
    onclose: null as null | (() => void),
    close: vi.fn(),
    send(data: string | Uint8Array) {
      if (typeof data !== "string") return;
      const { id, method, params } = JSON.parse(data);
      calls.push({ method, params });
      if (!(method in replies)) throw new Error("Unexpected RPC call: " + method);
      const reply = replies[method];
      const result = typeof reply === "function" ? reply(params) : reply;
      socket.onmessage!({ data: JSON.stringify({ jsonrpc: "2.0", id, result }) });
    },
  };

  render(<App socketFactory={() => socket as unknown as WebSocket} />);
  await act(async () => socket.onopen!());
  return { calls };
}

describe("Web App OMP end-to-end UI/UX integration", () => {
  it("creates an OMP chat thread with selected model and effort via ModelPickerPopover", async () => {
    const { calls } = await mountApp();

    openNewChatDraft(true);
    await waitFor(() => expect(screen.getByRole("button", { name: /选择模型与智能体/ })).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog).getByRole("tab", { name: "OMP" }));
    fireEvent.click(within(dialog).getByRole("option", { name: /OMP Pro/ }));

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog2 = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog2).getByRole("button", { name: "推理强度：超高" }));
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "hello omp" } });
    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);

    await waitFor(() => {
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "thread.create",
          params: expect.objectContaining({ adapter: { slot: "omp" } }),
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "thread.set_model",
          params: expect.objectContaining({
            thread_id: "omp-thread-new",
            adapter: { slot: "omp" },
            model: "lab/omp-pro",
            effort: "xhigh",
          }),
        }),
      );
      expect(calls).toContainEqual(
        expect.objectContaining({
          method: "thread.prompt",
          params: expect.objectContaining({ thread_id: "omp-thread-new", text: "hello omp" }),
        }),
      );
    });
  });

  it("renders OMP thread approval bar with Stdio ACP audit hint and OMP card in Settings", async () => {
    const { calls } = await mountApp();

    openThreadInWorkspace("OMP · omp-thre");
    await waitFor(() => expect(screen.getByText("拒绝理由会记入时间线审计")).toBeTruthy());

    fireEvent.change(screen.getByLabelText("审批拒绝理由 omp-req-1"), {
      target: { value: "先只读检查" },
    });
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));

    await waitFor(() => {
      expect(calls).toContainEqual({
        method: "inbox.resolve_permission",
        params: {
          target_node_id: "local",
          request_id: "omp-req-1",
          decision: "reject_once",
          reason: "先只读检查",
        },
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "设备设置" }));
    const ompHeading = await screen.findByRole("heading", { name: "OMP" });
    const ompCard = ompHeading.closest(".card") as HTMLElement;
    expect(ompCard.textContent).toContain("OMP 登录状态待确认，可运行命令核实当前账号：");
    expect(ompCard.textContent).toContain("omp login");
    expect(ompCard.textContent).not.toContain("npx");
  });
});

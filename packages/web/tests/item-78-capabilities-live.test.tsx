import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentCapabilitiesRefreshResult,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
} from "@hitch/protocol";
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
  default_model: null,
  default_effort: null,
  default_provider: null,
  args: [],
  extra_env: {},
  opens_as: "follow_default",
  tui_command: null,
  tui_extra_args: [],
};

function makeNodeSettings(nodeId: string, displayName: string): NodeSettingsSnapshot {
  return {
    node_id: nodeId,
    display_name: displayName,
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
      { ...baseSlot, adapter: { slot: "codex" }, label: "Codex", enabled: true },
      { ...baseSlot, adapter: { slot: "claude" }, label: "Claude", enabled: true },
    ],
    agent_probes: [],
  };
}

async function mountApp(options: {
  replies?: Record<string, unknown>;
} = {}) {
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
    "group.list": [],
    "group.list_messages": [],
    "bot.list": [],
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
    "hosts.list": {
      local_node_id: "local",
      local_display_name: "MacBook-Pro",
      servers: [
        {
          node_id: "remote-1",
          alias: "Linux-Build",
          endpoint_url: "wss://remote-1.local:9400",
          online: true,
          latency_ms: 12,
          daemon_version: "2.0.0",
        },
      ],
      ssh_targets: [],
    },
    "node.settings_get": ({ target_node_id }: { target_node_id?: string }) =>
      target_node_id === "remote-1"
        ? makeNodeSettings("remote-1", "Linux-Build")
        : makeNodeSettings("local", "MacBook-Pro"),
    "node.builtin_pi_providers_get": ({ target_node_id }: { target_node_id?: string }) => ({
      node_id: target_node_id ?? "local",
      config_revision: 1,
      providers: [],
    }),
    "node.agents_probe": [],
    "agent.capabilities_refresh": ({ node_id }: { node_id?: string }): AgentCapabilitiesRefreshResult => {
      if (node_id === "remote-1") {
        return {
          entries: [
            {
              adapter_slot: "codex",
              capability_source_version: "remote-v1",
              models: ["remote-codex-1"],
              model_info: [
                {
                  id: "remote-codex-1",
                  label: "Remote Codex 1",
                  source: "codex_cache",
                  context_window: 256_000,
                  reasoning_efforts: ["low", "high"],
                  default_effort: "high",
                },
              ],
              reasoning_efforts: ["low", "high"],
              default_model: "remote-codex-1",
              default_effort: "high",
              modes: ["read_only", "ask", "auto"],
              has_model_select: true,
              authority: "authoritative",
              stale_reason: null,
              probed_at_ms: 100,
            },
          ],
          degraded_slots: [],
        };
      }
      return {
        entries: [
          {
            adapter_slot: "codex",
            capability_source_version: "unknown",
            models: [],
            model_info: [],
            reasoning_efforts: [],
            modes: ["read_only", "ask", "auto"],
            has_model_select: true,
            authority: "degraded",
            stale_reason: "warming_up",
            probed_at_ms: 10,
          },
          {
            adapter_slot: "claude",
            capability_source_version: "unknown",
            models: [],
            model_info: [],
            reasoning_efforts: [],
            modes: ["read_only", "ask", "auto"],
            has_model_select: true,
            authority: "degraded",
            stale_reason: "warming_up",
            probed_at_ms: 10,
          },
        ],
        degraded_slots: ["codex", "claude"],
      };
    },
    "thread.list": [],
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

  return { calls, push };
}

describe("Item 78 end-to-end: event.capabilities_updated + 78-A model_info wiring", () => {
  it("immediately populates ModelPickerPopover labels, context windows, and per-model effort sliders on event.capabilities_updated without page refresh", async () => {
    const { push } = await mountApp();

    // Open model picker while daemon is still warming up (initially empty)
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    expect(within(dialog).getByText("Codex 暂无模型列表")).toBeTruthy();

    // Gateway pushes real 78-A AgentCapabilitiesRefreshResult via event.capabilities_updated
    const warmedPayload: AgentCapabilitiesRefreshResult = {
      entries: [
        {
          adapter_slot: "codex",
          capability_source_version: "0.104.0",
          models: ["gpt-5.4", "gpt-5.4-nano"],
          model_info: [
            {
              id: "gpt-5.4",
              label: "GPT-5.4 Flagship",
              source: "codex_cache",
              description: "Frontier reasoning model",
              context_window: 1_000_000,
              reasoning_efforts: ["low", "medium", "high", "xhigh"],
              default_effort: "high",
            },
            {
              id: "gpt-5.4-nano",
              label: "GPT-5.4 Nano",
              source: "codex_cache",
              description: "Fast non-reasoning model",
              context_window: 128_000,
              reasoning_efforts: [],
            },
          ],
          reasoning_efforts: ["low", "medium", "high", "xhigh"],
          default_model: "gpt-5.4",
          default_effort: "high",
          modes: ["read_only", "ask", "auto"],
          has_model_select: true,
          authority: "authoritative",
          stale_reason: null,
          probed_at_ms: 200,
        },
        {
          adapter_slot: "claude",
          capability_source_version: "2.1.0",
          models: ["claude-opus-4-6", "claude-haiku-4-5"],
          model_info: [
            {
              id: "claude-opus-4-6",
              label: "Claude Opus 4.6",
              source: "acp",
              context_window: 200_000,
              reasoning_efforts: ["low", "medium", "high", "max"],
              default_effort: "medium",
            },
            {
              id: "claude-haiku-4-5",
              label: "Claude Haiku 4.5",
              source: "acp",
              context_window: 200_000,
              reasoning_efforts: [],
            },
          ],
          reasoning_efforts: ["low", "medium", "high", "max"],
          default_model: "claude-opus-4-6",
          default_effort: "medium",
          modes: ["read_only", "ask", "auto"],
          has_model_select: true,
          authority: "authoritative",
          stale_reason: null,
          probed_at_ms: 200,
        },
      ],
      degraded_slots: [],
    };
    push("event.capabilities_updated", warmedPayload);

    // Without refreshing or reopening, full 78-A model_info labels and context windows appear immediately
    const flagshipOption = within(dialog).getByRole("option", { name: /GPT-5\.4 Flagship/ });
    expect(flagshipOption.textContent).toContain("1M");
    expect(flagshipOption.getAttribute("title")).toBe("Frontier reasoning model");
    const nanoOption = within(dialog).getByRole("option", { name: /GPT-5\.4 Nano/ });
    expect(nanoOption.textContent).toContain("128K");

    // Per-model reasoning effort slider reflects gpt-5.4's 4 levels including xhigh
    const slider = within(dialog).getByRole("slider", { name: "推理强度" });
    expect(slider.getAttribute("aria-valuemax")).toBe("3");
    expect(within(dialog).getByRole("button", { name: "推理强度：超高" })).toBeTruthy();

    // Selecting non-reasoning model hides the effort slider on reopen
    fireEvent.click(nanoOption);
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const reopened = screen.getByRole("dialog", { name: "选择模型与智能体" });
    expect(within(reopened).queryByRole("slider", { name: "推理强度" })).toBeNull();

    // Switching to Claude tab displays Claude Opus 4.6 with its own 200K window and max effort slider
    fireEvent.click(within(reopened).getByRole("tab", { name: "Claude" }));
    const opusOption = within(reopened).getByRole("option", { name: /Claude Opus 4\.6/ });
    expect(opusOption.textContent).toContain("200K");
    const claudeSlider = within(reopened).getByRole("slider", { name: "推理强度" });
    expect(claudeSlider.getAttribute("aria-valuemax")).toBe("3");
    expect(within(reopened).getByRole("button", { name: "推理强度：超高" })).toBeTruthy();
  });

  it("preserves rich model_info on degraded push and isolates local event.capabilities_updated from active remote node", async () => {
    const { push } = await mountApp();

    // 1. Push authoritative local capabilities first
    push("event.capabilities_updated", {
      entries: [
        {
          adapter_slot: "codex",
          capability_source_version: "0.104.0",
          models: ["gpt-5.4"],
          model_info: [
            {
              id: "gpt-5.4",
              label: "GPT-5.4 Authoritative",
              source: "codex_cache",
              context_window: 1_000_000,
              reasoning_efforts: ["low", "medium", "high"],
              default_effort: "high",
            },
          ],
          reasoning_efforts: ["low", "medium", "high"],
          default_model: "gpt-5.4",
          default_effort: "high",
          modes: ["read_only", "ask", "auto"],
          has_model_select: true,
          authority: "authoritative",
          stale_reason: null,
          probed_at_ms: 200,
        },
      ],
      degraded_slots: [],
    } satisfies AgentCapabilitiesRefreshResult);

    // 2. Subsequent degraded push with empty models must NOT lose rich model_info
    push("event.capabilities_updated", {
      entries: [
        {
          adapter_slot: "codex",
          capability_source_version: "0.104.0",
          models: [],
          model_info: [],
          reasoning_efforts: [],
          modes: ["read_only", "ask", "auto"],
          has_model_select: true,
          authority: "degraded",
          stale_reason: "probe_timeout",
          probed_at_ms: 250,
        },
      ],
      degraded_slots: ["codex"],
    } satisfies AgentCapabilitiesRefreshResult);

    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const localDialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    const retainedOption = within(localDialog).getByRole("option", { name: /GPT-5\.4 Authoritative/ });
    expect(retainedOption.textContent).toContain("1M");
    expect(within(localDialog).getByRole("slider", { name: "推理强度" })).toBeTruthy();

    // Close model picker and switch active composer node to remote-1
    fireEvent.keyDown(window, { key: "Escape" });
    const nodeBtn = screen.getByRole("button", { name: /目标设备/ });
    fireEvent.click(nodeBtn);
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Linux-Build/ }));
    });

    // 3. Push another local event.capabilities_updated while viewing remote-1
    push("event.capabilities_updated", {
      entries: [
        {
          adapter_slot: "codex",
          capability_source_version: "0.105.0",
          models: ["gpt-5.5-local"],
          model_info: [
            {
              id: "gpt-5.5-local",
              label: "GPT-5.5 Local Only",
              source: "codex_cache",
              context_window: 500_000,
              reasoning_efforts: ["medium", "high"],
              default_effort: "high",
            },
          ],
          reasoning_efforts: ["medium", "high"],
          default_model: "gpt-5.5-local",
          default_effort: "high",
          modes: ["read_only", "ask", "auto"],
          has_model_select: true,
          authority: "authoritative",
          stale_reason: null,
          probed_at_ms: 300,
        },
      ],
      degraded_slots: [],
    } satisfies AgentCapabilitiesRefreshResult);

    // Active remote-1 picker must still show remote-1's models, NOT local's
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const remoteDialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    expect(within(remoteDialog).getByRole("option", { name: /Remote Codex 1/ })).toBeTruthy();
    expect(within(remoteDialog).queryByRole("option", { name: /GPT-5\.5 Local Only/ })).toBeNull();
  });
});

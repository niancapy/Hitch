import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CachedAgentCapability,
  NodeAgentProbeStatus,
  NodeAgentSlotConfig,
  NodeSettingsSnapshot,
  PermissionRequest,
  UiSurfacePreferences,
} from "@hitch/protocol";
import {
  adapterDisplayName,
  adapterKey,
  adapterSlotDisplayName,
  Composer,
  IconAdapterMark,
  Settings,
  ThreadApprovalBar,
} from "../src";
import { readTarget, TargetFields } from "../src/components/TargetFields";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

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

const samplePrefs: UiSurfacePreferences = {
  default_worker_surface: "chat",
  auto_open_project_shell: false,
  remember_last_launch_choice_per_project: true,
  terminal_font_family: "JetBrains Mono",
  terminal_font_size: 13,
  terminal_line_height: 1.4,
  terminal_copy_on_select: false,
};

function makeSnapshot(ompProbe?: NodeAgentProbeStatus): NodeSettingsSnapshot {
  return {
    external_skill_sync: { enabled: false, targets: ["shared"] },
    node_id: "local",
    display_name: "Local Mac",
    os_arch: "darwin-arm64",
    daemon_version: "0.2.0",
    config_revision: 3,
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
    agent_probes: ompProbe ? [ompProbe] : [],
  };
}

describe("OMP adapter UI/UX contracts", () => {
  it("formats adapterKey, adapterDisplayName, adapterSlotDisplayName and renders a distinct OMP icon", () => {
    expect(adapterKey({ slot: "omp" })).toBe("omp");
    expect(adapterDisplayName({ slot: "omp" })).toBe("OMP");
    expect(adapterDisplayName({ slot: "omp" }, { compact: true })).toBe("OMP");
    expect(adapterDisplayName({ slot: "omp" }, { fallbackLabel: "Custom OMP" })).toBe("Custom OMP");
    expect(adapterSlotDisplayName("omp")).toBe("OMP");

    const ompRender = render(<IconAdapterMark slot="omp" size={16} />);
    const ompCircle = ompRender.container.querySelector("circle");
    const ompPaths = ompRender.container.querySelectorAll("path");
    expect(ompCircle).not.toBeNull();
    expect(ompPaths.length).toBe(3);
    ompRender.unmount();

    const piRender = render(<IconAdapterMark slot="system_pi" size={16} />);
    expect(piRender.container.querySelector("circle")).toBeNull();
    piRender.unmount();
  });

  it("exposes OMP in TargetFields and reads back AdapterKind { slot: 'omp' }", () => {
    const { container } = render(
      <form>
        <TargetFields
          nodes={[{ id: "local", name: "Local Mac", online: true }]}
          prefix="primary"
          initial={{ adapter: { slot: "omp" }, node_id: "local", model: "lab/fast", effort: "high" }}
        />
      </form>,
    );

    const select = container.querySelector('select[name="primaryslot"]') as HTMLSelectElement;
    expect(select.value).toBe("omp");
    expect(Array.from(select.options).some(opt => opt.value === "omp" && opt.textContent === "OMP")).toBe(true);

    const formData = new FormData(container.querySelector("form")!);
    expect(readTarget(formData, "primary")).toEqual({
      adapter: { slot: "omp" },
      node_id: "local",
      model: "lab/fast",
      effort: "high",
    });
  });

  it("renders OMP card in Settings without BuiltinPi provider field or npx bridge hints and localizes probe notes", () => {
    const missingCliProbe: NodeAgentProbeStatus = {
      adapter: { slot: "omp" },
      enabled: false,
      binary_found: false,
      resolved_path: null,
      version: null,
      auth_state: "unknown",
      quota_state: { state: "healthy" },
      detail_note: "CLI 探测返回退出码 1；未检测到可用 OMP CLI，请安装 oh-my-pi 并运行 omp login",
    };

    const { rerender, container } = render(
      <Settings
        snapshot={makeSnapshot(missingCliProbe)}
        localNodeId="local"
        section="models"
        prefs={samplePrefs}
        onSavePrefs={vi.fn()}
        onPatch={vi.fn()}
        onSave={vi.fn()}
        onProbe={vi.fn()}
        onRefresh={vi.fn()}
        busy={false}
      />,
    );

    const ompHeading = screen.getByRole("heading", { name: "OMP" });
    const ompCard = ompHeading.closest(".card") as HTMLElement;
    expect(ompCard).not.toBeNull();
    expect(within(ompCard).getByRole("switch", { name: "OMP" })).toBeTruthy();

    // Generic Stdio ACP card: no BuiltinPi provider field, no codex-acp/claude-agent-acp npx bridge tip
    expect(within(ompCard).queryByText("默认供应商")).toBeNull();
    expect(ompCard.textContent).not.toContain("codex-acp");
    expect(ompCard.textContent).not.toContain("claude-agent-acp");
    expect(ompCard.textContent).not.toContain("npx");
    expect(within(ompCard).getByPlaceholderText("自动发现")).toBeTruthy();
    expect(container.textContent).not.toContain("Hitch Agent 模型供应商");

    // Multi-note split on "；" + OMP missing CLI localization with command chip
    expect(ompCard.textContent).toContain("CLI 探测返回退出码 1");
    expect(ompCard.textContent).toContain("未检测到可用 OMP CLI，请先安装 oh-my-pi 后运行登录命令：");
    expect(Array.from(ompCard.querySelectorAll(".probe-code")).map(el => el.textContent)).toEqual(["omp login"]);

    // Missing credentials: deduplicates overlapping detail_note + auth_state.missing_credentials.hint
    const missingCredsProbe: NodeAgentProbeStatus = {
      adapter: { slot: "omp" },
      enabled: true,
      binary_found: true,
      resolved_path: "/usr/local/bin/omp",
      version: "19.9.0",
      auth_state: { missing_credentials: { hint: "请运行 omp login 或配置模型供应商凭据" } },
      quota_state: { state: "healthy" },
      detail_note: "未发现 OMP 登录凭据，请运行 omp login",
    };
    rerender(
      <Settings
        snapshot={makeSnapshot(missingCredsProbe)}
        localNodeId="local"
        section="models"
        prefs={samplePrefs}
        onSavePrefs={vi.fn()}
        onPatch={vi.fn()}
        onSave={vi.fn()}
        onProbe={vi.fn()}
        onRefresh={vi.fn()}
        busy={false}
      />,
    );
    expect(ompCard.textContent).toContain("未发现 OMP 登录凭据，请运行登录命令：");
    expect(Array.from(ompCard.querySelectorAll(".probe-code")).map(el => el.textContent)).toEqual(["omp login"]);

    // Auth unknown note from probe.rs
    const unknownAuthProbe: NodeAgentProbeStatus = {
      adapter: { slot: "omp" },
      enabled: true,
      binary_found: true,
      resolved_path: "/usr/local/bin/omp",
      version: "19.9.0",
      auth_state: "unknown",
      quota_state: { state: "healthy" },
      detail_note: "OMP 登录状态未确认，请运行 omp login 核实",
    };
    rerender(
      <Settings
        snapshot={makeSnapshot(unknownAuthProbe)}
        localNodeId="local"
        section="models"
        prefs={samplePrefs}
        onSavePrefs={vi.fn()}
        onPatch={vi.fn()}
        onSave={vi.fn()}
        onProbe={vi.fn()}
        onRefresh={vi.fn()}
        busy={false}
      />,
    );
    expect(ompCard.textContent).toContain("OMP 登录状态待确认，可运行命令核实当前账号：");
    expect(Array.from(ompCard.querySelectorAll(".probe-code")).map(el => el.textContent)).toEqual(["omp login"]);

    // Hint-only missing credentials (detail_note: null)
    const hintOnlyProbe: NodeAgentProbeStatus = {
      adapter: { slot: "omp" },
      enabled: true,
      binary_found: true,
      resolved_path: "/usr/local/bin/omp",
      version: "19.9.0",
      auth_state: { missing_credentials: { hint: "请运行 omp login 或配置模型供应商凭据" } },
      quota_state: { state: "healthy" },
      detail_note: null,
    };
    rerender(
      <Settings
        snapshot={makeSnapshot(hintOnlyProbe)}
        localNodeId="local"
        section="models"
        prefs={samplePrefs}
        onSavePrefs={vi.fn()}
        onPatch={vi.fn()}
        onSave={vi.fn()}
        onProbe={vi.fn()}
        onRefresh={vi.fn()}
        busy={false}
      />,
    );
    expect(ompCard.textContent).toContain("尚未完成登录，请配置模型供应商凭据或运行登录命令：");
    expect(Array.from(ompCard.querySelectorAll(".probe-code")).map(el => el.textContent)).toEqual(["omp login"]);
  });

  it("loads OMP capability models and reasoning efforts in Composer/ModelPickerPopover and submits omp adapter", () => {
    const onSend = vi.fn();
    const capabilities: CachedAgentCapability[] = [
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
        models: ["lab/alpha", "lab/beta"],
        model_info: [
          {
            id: "lab/alpha",
            label: "OMP Alpha",
            source: "acp",
            description: "Default OMP model",
            reasoning_efforts: ["low", "medium", "high"],
            default_effort: "medium",
            context_window: 200_000,
          },
          {
            id: "lab/beta",
            label: "OMP Beta",
            source: "acp",
            description: "Deep reasoning model",
            reasoning_efforts: ["low", "high", "xhigh"],
            default_effort: "high",
            context_window: 1_000_000,
          },
        ],
        default_model: "lab/alpha",
        reasoning_efforts: ["low", "medium", "high"],
        default_effort: "medium",
        modes: ["ask", "auto", "full_access"],
        has_model_select: true,
        authority: "authoritative",
        stale_reason: null,
        probed_at_ms: 1_700_000_000_000,
      },
    ];

    render(
      <Composer
        nodes={[{ id: "local", name: "Local Mac" }]}
        snapshot={makeSnapshot()}
        capabilities={capabilities}
        preferredAdapter="omp"
        busy={false}
        text="run omp check"
        onTextChange={vi.fn()}
        onNodeChange={vi.fn()}
        onSend={onSend}
      />,
    );

    // Open ModelPickerPopover and verify OMP rail + models + reasoning efforts
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog = screen.getByRole("dialog", { name: "选择模型与智能体" });
    expect(within(dialog).getByRole("tab", { name: "OMP" })).toBeTruthy();
    expect(within(dialog).getByRole("option", { name: /OMP Alpha/ })).toBeTruthy();
    const betaOption = within(dialog).getByRole("option", { name: /OMP Beta/ });
    fireEvent.click(betaOption);

    // Reopen popover to pick "xhigh" effort for OMP Beta
    fireEvent.click(screen.getByRole("button", { name: /选择模型与智能体/ }));
    const dialog2 = screen.getByRole("dialog", { name: "选择模型与智能体" });
    fireEvent.click(within(dialog2).getByRole("button", { name: "推理强度：超高" }));
    fireEvent.keyDown(window, { key: "Escape" });

    fireEvent.submit(screen.getByLabelText("消息").closest("form")!);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        adapter: { slot: "omp" },
        model: "lab/beta",
        effort: "xhigh",
        text: "run omp check",
      }),
    );
  });

  it("treats OMP as a Stdio ACP adapter in ThreadApprovalBar and resolves decisions with reason", () => {
    const onResolve = vi.fn();
    const onDraft = vi.fn();
    const req: PermissionRequest = {
      request_id: "req-omp-1",
      node_id: "local",
      thread_id: "thread-omp-1",
      turn_id: "turn-1",
      tool_name: "bash",
      summary: JSON.stringify({ command: "rm -rf /tmp/demo" }),
      options: ["allow_once", "allow_always", "reject_once"],
      created_at_ms: 1_700_000_000_000,
    };

    render(
      <ThreadApprovalBar
        requests={[req]}
        adapter={{ slot: "omp" }}
        drafts={{ "req-omp-1": "仅允许在工作区内操作" }}
        onDraft={onDraft}
        onResolve={onResolve}
        busy={false}
      />,
    );

    expect(screen.getByText("拒绝理由会记入时间线审计")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "拒绝" }));
    expect(onResolve).toHaveBeenCalledWith({
      target_node_id: "local",
      request_id: "req-omp-1",
      decision: "reject_once",
      reason: "仅允许在工作区内操作",
    });
  });
});

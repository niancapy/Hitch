import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HitchRpcClient,
  type HostsListResult,
  type NodeSelfUpgradeResult,
  type NodeSettingsSnapshot,
  type PermissionRequest,
  type UiSurfacePreferences,
} from "@hitch/protocol";
import * as uiCore from "../src";
import { Inbox, RemoteHosts, Settings } from "../src";

const prefs: UiSurfacePreferences = {
  default_worker_surface: "chat",
  auto_open_project_shell: false,
  remember_last_launch_choice_per_project: true,
  terminal_font_family: "JetBrains Mono",
  terminal_font_size: 13,
  terminal_line_height: 1.25,
  terminal_copy_on_select: false,
};

const snapshot: NodeSettingsSnapshot = {
  external_skill_sync: { enabled: false, targets: ["shared"] },
  node_id: "linux-dev",
  display_name: "Linux-DevBox",
  os_arch: "linux-x86_64",
  daemon_version: "0.5.2",
  config_revision: 4,
  worktree_root: "/srv/worktrees",
  daily_api_cap_usd: 20,
  today_api_spent_usd: 4.75,
  enable_os_sandbox: true,
  auto_allow_command_prefixes: [],
  agent_configs: [],
  agent_probes: [],
  builtin_pi_providers: [],
};

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("unslop views polish", () => {
  it("renders RemoteHosts with unified Chinese heading and de-noised metadata", () => {
    const hosts: HostsListResult = {
      local_node_id: "local-mac",
      local_display_name: "MacBook-Pro",
      relay_status: "registered",
      servers: [
        {
          node_id: "node-gpu",
          alias: "GPU-Box",
          endpoint_url: "ws://10.0.0.8:9400",
          online: true,
          latency_ms: 14,
          daemon_version: "0.6.1",
          active_path: "direct_ws",
          reconnect_on_launch: false,
          enabled_agents: [],
        },
      ],
      ssh_targets: [
        {
          target_id: "ssh-1",
          label: "Build-Server",
          source: { kind: "ssh_config", alias: "build" },
          hostname: "10.0.0.9",
          port: 22,
          username: "dev",
          identity_file: null,
          proxy_jump: null,
          use_multiplexing: false,
          reconnect_on_launch: false,
          bound_node_id: "node-gpu",
          connection_state: { status: "connected", daemon_version: "0.6.1" },
        },
      ],
    };

    const { container } = render(
      <RemoteHosts
        client={new HitchRpcClient("ws://test")}
        hosts={hosts}
        busy={false}
        run={vi.fn().mockResolvedValue(true)}
        refresh={vi.fn().mockResolvedValue(undefined)}
        bootstrap={{}}
        connect={vi.fn()}
        onManage={vi.fn()}
        onTerminal={vi.fn()}
      />,
    );

    expect(screen.getByRole("heading", { level: 1, name: "网格主机" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Remote Hosts" })).toBeNull();

    const serverCard = screen.getByText("GPU-Box").closest("section")!;
    expect(serverCard.querySelectorAll(".badge").length).toBe(1);
    expect(within(serverCard).getByText(/14 ms · hitchd 0\.6\.1/)).toBeTruthy();

    const sshCard = screen.getByText("Build-Server").closest("section")!;
    expect(sshCard.querySelectorAll(".badge").length).toBe(1);
    expect(within(sshCard).getByText(".ssh/config").className).toContain("meta");

    const relayCard = screen.getByRole("heading", { name: "自托管盲中继" }).nextElementSibling as HTMLElement;
    expect(relayCard.querySelectorAll("button.primary").length).toBe(1);
    expect(container.textContent).not.toContain("自动 (Auto)");
  });

  it("removes bilingual tails in Settings and keeps data-outcome with de-noised upgrade receipt", () => {
    const baseProps = {
      snapshot,
      localNodeId: "local-node",
      prefs,
      onSavePrefs: vi.fn(),
      onPatch: vi.fn(),
      onSave: vi.fn(),
      onProbe: vi.fn(),
      onRefresh: vi.fn(),
      onSelfUpgrade: vi.fn(),
      busy: false,
    };

    const promoted: NodeSelfUpgradeResult = {
      node_id: "linux-dev",
      outcome: "promoted",
      previous_version: "0.5.2",
      active_version: "0.6.0",
      observed_ms: 25_000,
      rollback_reason: null,
    };

    const { rerender } = render(<Settings {...baseProps} upgradeResult={promoted} />);

    expect(screen.getByRole("heading", { name: "工作台与终端" })).toBeTruthy();
    expect(screen.queryByText(/Workbench & Terminal/)).toBeNull();
    expect(screen.getByRole("option", { name: "聊天" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "终端" })).toBeTruthy();
    expect(screen.queryByText(/聊天 · Chat|终端 · Terminal/)).toBeNull();

    const promotedReceipt = screen.getByRole("status", { name: "Daemon 热升级结果" });
    expect(promotedReceipt.getAttribute("data-outcome")).toBe("promoted");
    expect(promotedReceipt.textContent).toContain("热升级已生效");
    expect(promotedReceipt.textContent).not.toContain("Promoted");
    expect(promotedReceipt.querySelectorAll(".badge").length).toBe(1);
    expect(promotedReceipt.textContent).toContain("0.5.2 -> 0.6.0");
    expect(promotedReceipt.textContent).toContain("25000 ms");

    rerender(
      <Settings
        {...baseProps}
        upgradeResult={{ ...promoted, outcome: "rolled_back", active_version: "0.5.2", rollback_reason: "crash" }}
      />,
    );
    const rolledBackReceipt = screen.getByRole("alert", { name: "Daemon 热升级结果" });
    expect(rolledBackReceipt.getAttribute("data-outcome")).toBe("rolled_back");
    expect(rolledBackReceipt.textContent).toContain("看门狗已自动回滚");
    expect(rolledBackReceipt.textContent).not.toContain("RolledBack");

    rerender(
      <Settings
        {...baseProps}
        upgradeResult={{ ...promoted, outcome: "rejected", active_version: "0.5.2", rollback_reason: "bad sha" }}
      />,
    );
    const rejectedReceipt = screen.getByRole("alert", { name: "Daemon 热升级结果" });
    expect(rejectedReceipt.getAttribute("data-outcome")).toBe("rejected");
    expect(rejectedReceipt.textContent).toContain("升级已拒绝");
    expect(rejectedReceipt.textContent).not.toContain("Rejected");
  });

  it("renders cross-platform shortcut keycaps via shared formatShortcut helper", () => {
    const baseProps = {
      snapshot,
      localNodeId: "linux-dev",
      section: "appearance" as const,
      prefs,
      onSavePrefs: vi.fn(),
      onPatch: vi.fn(),
      onSave: vi.fn(),
      onProbe: vi.fn(),
      onRefresh: vi.fn(),
      busy: false,
    };

    const { rerender } = render(<Settings {...baseProps} platform="macos" />);
    expect(screen.getByText("⌘K")).toBeTruthy();
    expect(screen.getByText("⌘B")).toBeTruthy();
    expect(screen.getByText("⌃`")).toBeTruthy();
    expect(screen.queryByText("⌘`")).toBeNull();
    expect(screen.getByText("⌘,")).toBeTruthy();

    rerender(<Settings {...baseProps} platform="windows" />);
    expect(screen.getByText("Ctrl K")).toBeTruthy();
    expect(screen.getByText("Ctrl B")).toBeTruthy();
    expect(screen.getByText("Ctrl `")).toBeTruthy();
    expect(screen.getByText("Ctrl ,")).toBeTruthy();

    rerender(<Settings {...baseProps} platform="linux" />);
    expect(screen.getByText("Ctrl K")).toBeTruthy();
    expect(screen.getByText("Ctrl `")).toBeTruthy();
  });

  it("removes legacy GroupChatPanel export and localizes Inbox permission badge", () => {
    expect("GroupChatPanel" in uiCore).toBe(false);
    expect(Object.keys(uiCore).some(name => /GroupChat/i.test(name))).toBe(false);

    const req: PermissionRequest = {
      request_id: "req-1",
      node_id: "linux-dev",
      thread_id: "th-1",
      turn_id: "turn-1",
      tool_name: "Bash",
      summary: "ls -la",
      options: ["allow_once", "reject_once"],
      created_at_ms: 1,
    };
    render(
      <Inbox
        requests={[req]}
        threads={[]}
        drafts={{}}
        onDraft={vi.fn()}
        onResolve={vi.fn()}
        onCancel={vi.fn()}
        busy={false}
      />,
    );
    expect(screen.getByText("权限审批")).toBeTruthy();
    expect(screen.queryByText("Permission")).toBeNull();
  });
});

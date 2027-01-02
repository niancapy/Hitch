import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  NodeSelfUpgradeResult, NodeSettingsSnapshot, UiSurfacePreferences,
} from "@hitch/protocol";
import { Settings } from "../src";

const prefs: UiSurfacePreferences = {
  default_worker_surface: "chat",
  auto_open_project_shell: false,
  remember_last_launch_choice_per_project: true,
  terminal_font_family: "JetBrains Mono",
  terminal_font_size: 13,
  terminal_line_height: 1.25,
  terminal_copy_on_select: false,
};

const remoteSnapshot: NodeSettingsSnapshot = {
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("handles Settings remote Daemon one-click self-upgrade with promoted, rolled_back, rejected and error feedback", async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const onSelfUpgrade = vi.fn();
  const baseProps = {
    snapshot: remoteSnapshot,
    localNodeId: "local-node",
    prefs,
    onSavePrefs: vi.fn(),
    onPatch: vi.fn(),
    onSave: vi.fn(),
    onProbe: vi.fn(),
    onRefresh: vi.fn(),
    onSelfUpgrade,
    busy: false,
  };

  const { rerender } = render(<Settings {...baseProps} />);
  expect(screen.getByRole("heading", { name: "一键热升级远端 Daemon" })).toBeTruthy();

  // Source placeholder uses cache://hitchd-0.6.0 (not cache:hitchd-0.6.0) and empty SHA-256 is rejected client-side.
  const sourceInput = screen.getByLabelText("升级源") as HTMLInputElement;
  expect(sourceInput.placeholder).toContain("cache://hitchd-0.6.0");
  expect(sourceInput.placeholder).not.toContain("cache:hitchd-0.6.0");

  fireEvent.change(sourceInput, { target: { value: "cache://hitchd-0.6.0" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "一键热升级远端 Daemon" }));
  });
  expect(onSelfUpgrade).not.toHaveBeenCalled();
  expect(screen.getByRole("alert").textContent).toContain("SHA-256");

  // Submit source + mandatory sha256 + expected_version + observation_window_ms
  fireEvent.change(sourceInput, { target: { value: "https://releases.hitch.dev/hitchd-0.6.0.tar.gz" } });
  fireEvent.change(screen.getByLabelText("校验 SHA-256"), { target: { value: "a".repeat(64) } });
  fireEvent.change(screen.getByLabelText("期望版本"), { target: { value: "0.6.0" } });
  fireEvent.change(screen.getByLabelText("观察窗口 ms"), { target: { value: "25000" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "一键热升级远端 Daemon" }));
  });
  expect(onSelfUpgrade).toHaveBeenCalledWith({
    target_node_id: "linux-dev",
    source: "https://releases.hitch.dev/hitchd-0.6.0.tar.gz",
    expected_sha256: "a".repeat(64),
    expected_version: "0.6.0",
    observation_window_ms: 25000,
  });

  // Promoted result
  const promoted: NodeSelfUpgradeResult = {
    node_id: "linux-dev",
    outcome: "promoted",
    previous_version: "0.5.2",
    active_version: "0.6.0",
    observed_ms: 25000,
    rollback_reason: null,
  };
  rerender(<Settings {...baseProps} upgradeResult={promoted} />);
  const promotedReceipt = screen.getByRole("status", { name: "Daemon 热升级结果" });
  expect(promotedReceipt.getAttribute("data-outcome")).toBe("promoted");
  expect(promotedReceipt.textContent).toContain("热升级已生效");
  expect(promotedReceipt.textContent).toContain("0.5.2 -> 0.6.0");
  expect(promotedReceipt.textContent).toContain("25000 ms");

  // RolledBack result shows alert & rollback_reason
  const rolledBack: NodeSelfUpgradeResult = {
    node_id: "linux-dev",
    outcome: "rolled_back",
    previous_version: "0.5.2",
    active_version: "0.5.2",
    observed_ms: 12000,
    rollback_reason: "new daemon crashed during /health watchdog probe",
  };
  rerender(<Settings {...baseProps} upgradeResult={rolledBack} />);
  const rollbackAlert = screen.getByRole("alert", { name: "Daemon 热升级结果" });
  expect(rollbackAlert.getAttribute("data-outcome")).toBe("rolled_back");
  expect(rollbackAlert.textContent).toContain("看门狗已自动回滚");
  expect(rollbackAlert.textContent).toContain("0.5.2 -> 0.5.2");
  expect(rollbackAlert.textContent).toContain("12000 ms");
  expect(rollbackAlert.textContent).toContain("new daemon crashed during /health watchdog probe");

  // Rejected result
  const rejected: NodeSelfUpgradeResult = {
    node_id: "linux-dev",
    outcome: "rejected",
    previous_version: "0.5.2",
    active_version: "0.5.2",
    observed_ms: 0,
    rollback_reason: "sha256 digest mismatch",
  };
  rerender(<Settings {...baseProps} upgradeResult={rejected} />);
  const rejectedAlert = screen.getByRole("alert", { name: "Daemon 热升级结果" });
  expect(rejectedAlert.getAttribute("data-outcome")).toBe("rejected");
  expect(rejectedAlert.textContent).toContain("升级已拒绝");
  expect(screen.getByRole("alert", { name: "Daemon 热升级结果" }).textContent).toContain("sha256 digest mismatch");

  // RPC failure never swallowed and preserves source input
  rerender(<Settings {...baseProps} upgradeError="peer connection reset during upgrade" />);
  expect(screen.getByRole("alert", { name: "热升级错误" }).textContent).toContain("peer connection reset during upgrade");
  expect((screen.getByLabelText("升级源") as HTMLInputElement).value).toBe("https://releases.hitch.dev/hitchd-0.6.0.tar.gz");
});

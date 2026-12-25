import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  BoardIssue, MeshResourceDashboard, NodeSelfUpgradeResult, NodeSettingsSnapshot,
  ProjectMount, ProjectSummary, TraceWaterfall, UiSurfacePreferences,
} from "@hitch/protocol";
import {
  BoardWorkbench, ResourceDashboardPanel, Settings, TraceWaterfallPanel,
} from "../src";

const nodes = [
  { id: "linux-dev", name: "Linux-DevBox", online: true, os: "linux-x86_64" },
  { id: "win-pc", name: "Windows-PC", online: true, os: "windows-x86_64" },
];

const sampleWaterfall: TraceWaterfall = {
  trace_id: "tr-mesh-991",
  issue_id: "iss-42",
  started_at_ms: 10_000,
  ended_at_ms: 15_000,
  total_duration_ms: 5_000,
  nodes_involved: ["linux-dev", "win-pc"],
  spans: [
    {
      span_id: "sp-thread",
      parent_span_id: null,
      node_id: "linux-dev",
      kind: "thread",
      label: "Main Issue Thread",
      adapter: { slot: "codex" },
      status: "completed",
      started_at_ms: 10_000,
      ended_at_ms: 15_000,
      duration_ms: 5_000,
      detail: "Root orchestration thread",
    },
    {
      span_id: "sp-turn",
      parent_span_id: "sp-thread",
      node_id: "linux-dev",
      kind: "turn",
      label: "Turn #1 Implement Patch",
      adapter: { slot: "codex" },
      status: "completed",
      started_at_ms: 10_200,
      ended_at_ms: 12_200,
      duration_ms: 2_000,
      detail: null,
    },
    {
      span_id: "sp-worker",
      parent_span_id: "sp-turn",
      node_id: "linux-dev",
      kind: "worker_run",
      label: "Linux Codex Worker",
      adapter: { slot: "codex" },
      status: "ok",
      started_at_ms: 10_500,
      ended_at_ms: 12_000,
      duration_ms: 1_500,
      detail: "Edited 3 files cleanly",
    },
    {
      span_id: "sp-handoff",
      parent_span_id: "sp-thread",
      node_id: "win-pc",
      kind: "handoff",
      label: "Cross-Node Handoff to Windows",
      adapter: { slot: "claude" },
      status: "completed",
      started_at_ms: 12_200,
      ended_at_ms: 12_700,
      duration_ms: 500,
      detail: "Synced workspace hash abc123",
    },
    {
      span_id: "sp-verify",
      parent_span_id: "sp-handoff",
      node_id: "win-pc",
      kind: "verify_gate",
      label: "Windows ConPTY Verify Gate",
      adapter: null,
      status: "failed",
      started_at_ms: 12_700,
      ended_at_ms: 14_700,
      duration_ms: 2_000,
      detail: "cargo test -p hitchd-pty exited 101",
    },
    {
      span_id: "sp-artifact",
      parent_span_id: "sp-verify",
      node_id: "win-pc",
      kind: "artifact",
      label: "Upload failure-log.txt",
      adapter: null,
      status: "ok",
      started_at_ms: 14_700,
      ended_at_ms: 15_000,
      duration_ms: 300,
      detail: "sha256:99887766",
    },
  ],
};

const sampleDashboard: MeshResourceDashboard = {
  utc_date: "2026-12-25",
  total_spent_usd: 14.75,
  total_spent_micros: 14_750_000,
  online_nodes: 2,
  total_nodes: 3,
  alert_slots: [
    {
      node_id: "linux-dev",
      node_name: "Linux-DevBox",
      adapter: { slot: "claude" },
      kind: "cooldown",
      reason: "HTTP 429 rate limited",
      remaining_cooldown_ms: 125_000,
      spent_usd: 4.75,
      cap_usd: 20,
    },
    {
      node_id: "win-pc",
      node_name: "Windows-PC",
      adapter: { slot: "codex" },
      kind: "daily_budget_reached",
      reason: "Daily API spend reached $10.00 cap",
      remaining_cooldown_ms: null,
      spent_usd: 10,
      cap_usd: 10,
    },
  ],
  nodes: [
    {
      node_id: "linux-dev",
      display_name: "Linux-DevBox",
      online: true,
      utc_date: "2026-12-25",
      daily_cap_usd: 20,
      today_spent_usd: 4.75,
      spent_micros: 4_750_000,
      cap_micros: 20_000_000,
      budget_reached: false,
      cost_entries: [
        {
          adapter_slot: "codex",
          provider_name: "openai",
          input_tokens: 120_000,
          output_tokens: 24_000,
          est_cost_usd: 4.75,
        },
      ],
      cooldowns: [
        {
          node_id: "linux-dev",
          adapter: { slot: "claude" },
          reset_at_ms: 1_766_640_000_000,
          reason: "HTTP 429 rate limited",
        },
      ],
      workload: { active_threads: 4, running_workers: 2, open_issues: 5 },
    },
    {
      node_id: "win-pc",
      display_name: "Windows-PC",
      online: true,
      utc_date: "2026-12-25",
      daily_cap_usd: 10,
      today_spent_usd: 10,
      spent_micros: 10_000_000,
      cap_micros: 10_000_000,
      budget_reached: true,
      cost_entries: [
        {
          adapter_slot: "codex",
          provider_name: "openai",
          input_tokens: 250_000,
          output_tokens: 55_000,
          est_cost_usd: 10,
        },
      ],
      cooldowns: [],
      workload: { active_threads: 1, running_workers: 0, open_issues: 2 },
    },
  ],
};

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

it("renders multi-node TraceWaterfallPanel with percentage bars, span detail expansion and direct trace_id queries", async () => {
  const onQuery = vi.fn();
  const onJumpToIssue = vi.fn();

  const { container, rerender } = render(<TraceWaterfallPanel
    waterfall={sampleWaterfall}
    nodes={nodes}
    loading={false}
    onQuery={onQuery}
    onJumpToIssue={onJumpToIssue}
  />);

  // Summary metadata: trace_id, total_duration_ms, nodes_involved
  expect(screen.getByText("tr-mesh-991")).toBeTruthy();
  expect(screen.getByText(/总耗时 5.00 s \(5000 ms\)/)).toBeTruthy();
  expect(screen.getByText(/涉及节点（2）/)).toBeTruthy();
  expect(screen.getByRole("button", { name: /Linux-DevBox \(linux-x86_64\)/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /Windows-PC \(windows-x86_64\)/ })).toBeTruthy();

  // All 6 span kinds rendered across Linux & Windows
  for (const kind of ["thread", "turn", "worker_run", "handoff", "verify_gate", "artifact"]) {
    expect(screen.getByText(kind)).toBeTruthy();
  }

  // Exact percentage positioning for sp-worker (10500..12000 out of 10000..15000 => left 10%, width 30%)
  const workerBar = container.querySelector('[data-span-id="sp-worker"]') as HTMLElement;
  expect(workerBar).toBeTruthy();
  expect(workerBar.dataset.leftPct).toBe("10.00");
  expect(workerBar.dataset.widthPct).toBe("30.00");
  expect(workerBar.style.left).toBe("10%");
  expect(workerBar.style.width).toBe("30%");

  // Verify gate failure bar marked failed (12700..14700 => left 54%, width 40%)
  const verifyBar = container.querySelector('[data-span-id="sp-verify"]') as HTMLElement;
  expect(verifyBar.dataset.failed).toBe("true");
  expect(verifyBar.dataset.leftPct).toBe("54.00");
  expect(verifyBar.dataset.widthPct).toBe("40.00");

  // Expand span detail
  fireEvent.click(screen.getByRole("button", { name: /Windows ConPTY Verify Gate/ }));
  const detailRegion = screen.getByRole("region", { name: "Span 详情 sp-verify" });
  expect(within(detailRegion).getByText("cargo test -p hitchd-pty exited 101")).toBeTruthy();
  expect(within(detailRegion).getByText(/sp-handoff/)).toBeTruthy();

  // Filter by Windows node pill
  fireEvent.click(screen.getByRole("button", { name: /Windows-PC \(windows-x86_64\)/ }));
  expect(screen.queryByText("Linux Codex Worker")).toBeNull();
  expect(screen.getByText("Windows ConPTY Verify Gate")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: /全部节点 \(6\)/ }));
  expect(screen.getByText("Linux Codex Worker")).toBeTruthy();

  // Direct trace_id query with remote toggle
  fireEvent.change(screen.getByLabelText("Trace ID"), { target: { value: "tr-direct-77" } });
  fireEvent.click(screen.getByRole("button", { name: /查询 Trace/ }));
  expect(onQuery).toHaveBeenCalledWith({ trace_id: "tr-direct-77", include_remote_nodes: true });

  // Jump back to issue
  fireEvent.click(screen.getByRole("button", { name: /关联卡片：iss-42/ }));
  expect(onJumpToIssue).toHaveBeenCalledWith("iss-42");

  // Error display is never swallowed
  rerender(<TraceWaterfallPanel
    nodes={nodes}
    loading={false}
    error="trace_id not found on mesh"
    onQuery={onQuery}
  />);
  expect(screen.getByRole("alert").textContent).toContain("trace_id not found on mesh");
});

it("renders ResourceDashboardPanel with mesh totals, cooldown & budget alerts, node progress bars and workloads", () => {
  const onLoad = vi.fn();
  const onClearCooldown = vi.fn();
  const onManageNode = vi.fn();

  const { rerender } = render(<ResourceDashboardPanel
    dashboard={sampleDashboard}
    loading={false}
    onLoad={onLoad}
    onClearCooldown={onClearCooldown}
    onManageNode={onManageNode}
  />);

  // Overview KPIs
  expect(screen.getByText("$14.75")).toBeTruthy();
  expect(screen.getByText("2 / 3")).toBeTruthy();
  expect(screen.getByText("2 Worker")).toBeTruthy();
  expect(screen.getByText(/活跃线程 5 · 开放卡片 7/)).toBeTruthy();

  // Alert slots distinguish cooldown (remaining ms) vs daily_budget_reached
  const alertsRegion = screen.getByRole("region", { name: "告警槽位汇总" });
  expect(within(alertsRegion).getByText(/冷却中 · Cooldown/)).toBeTruthy();
  expect(within(alertsRegion).getByText(/剩余冷却 2m 5s/)).toBeTruthy();
  expect(within(alertsRegion).getByText(/预算超限 · Daily Budget Reached/)).toBeTruthy();
  expect(within(alertsRegion).getByText("$10.00 / $10.00")).toBeTruthy();

  // Clear cooldown & manage node actions
  fireEvent.click(within(alertsRegion).getByRole("button", { name: "解除冷却" }));
  expect(onClearCooldown).toHaveBeenCalledWith("linux-dev", { slot: "claude" });
  fireEvent.click(within(alertsRegion).getAllByRole("button", { name: /设备设置/ })[1]!);
  expect(onManageNode).toHaveBeenCalledWith("win-pc");

  // Node cards: budget progress bar, provider breakdown, workload
  const linuxProgress = screen.getByLabelText("Linux-DevBox 日预算进度") as HTMLProgressElement;
  expect(linuxProgress.max).toBe(20);
  expect(linuxProgress.value).toBe(4.75);
  const winProgress = screen.getByLabelText("Windows-PC 日预算进度") as HTMLProgressElement;
  expect(winProgress.className).toContain("over-budget");
  expect(screen.getAllByText(/openai/).length).toBeGreaterThanOrEqual(2);

  // Date query
  fireEvent.change(screen.getByLabelText("UTC 日期"), { target: { value: "2026-12-24" } });
  fireEvent.click(screen.getByRole("button", { name: "查询日期" }));
  expect(onLoad).toHaveBeenCalledWith("2026-12-24");

  // Error alert
  rerender(<ResourceDashboardPanel loading={false} error="mesh rpc timeout" onLoad={onLoad} />);
  expect(screen.getByRole("alert").textContent).toContain("mesh rpc timeout");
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
  expect(promotedReceipt.textContent).toContain("Promoted");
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
  expect(rollbackAlert.textContent).toContain("RolledBack");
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
  expect(screen.getByRole("alert", { name: "Daemon 热升级结果" }).textContent).toContain("Rejected");
  expect(screen.getByRole("alert", { name: "Daemon 热升级结果" }).textContent).toContain("sha256 digest mismatch");

  // RPC failure never swallowed and preserves source input
  rerender(<Settings {...baseProps} upgradeError="peer connection reset during upgrade" />);
  expect(screen.getByRole("alert", { name: "热升级错误" }).textContent).toContain("peer connection reset during upgrade");
  expect((screen.getByLabelText("升级源") as HTMLInputElement).value).toBe("https://releases.hitch.dev/hitchd-0.6.0.tar.gz");
});

it("exposes prominent Trace Waterfall action button in BoardWorkbench issue detail panel", () => {
  const project: ProjectSummary = {
    project_id: "proj-1", name: "Hitch v2", conventions_path: "AGENTS.md",
    max_auto_cycles: 3, verify_commands: [], mount_count: 1, active_issue_count: 1, last_hlc_key: "1",
  };
  const mount: ProjectMount = {
    mount_id: "mnt-1", project_id: "proj-1", node_id: "linux-dev", role: "primary-dev",
    local_path: "/srv/hitch", strategy_kind: "git_worktree",
    worktree_include: [], setup_commands: [], verify_commands: [], last_hlc_key: "1", deleted: false,
  };
  const issue: BoardIssue = {
    issue_id: "iss-trace-1", project_id: "proj-1", parent_issue_id: null,
    title: "Cross-Node Trace Verification", description_md: "Verify trace jump",
    column_state: "in_review", target_mount_id: "mnt-1", blocked_by: [],
    assigned_profile: null, auto_retry_count: 0, verify_receipt: null, last_hlc_key: "1", deleted: false,
  };
  const onInspectTrace = vi.fn();

  render(<BoardWorkbench
    projects={[project]} mounts={[mount]} issues={[issue]} nodes={nodes} profiles={[]}
    commentsByIssue={{}} artifactsByIssue={{}}
    selectedProjectId="proj-1" selectedIssueId="iss-trace-1"
    onSelectProject={vi.fn()} onSelectIssue={vi.fn()} busy={false}
    onProjectUpsert={vi.fn().mockResolvedValue(true)} onProjectDelete={vi.fn().mockResolvedValue(true)}
    onMountUpsert={vi.fn().mockResolvedValue(true)} onMountDelete={vi.fn().mockResolvedValue(true)}
    onIssueCreate={vi.fn().mockResolvedValue(undefined)} onIssueUpdate={vi.fn().mockResolvedValue(undefined)}
    onIssueMove={vi.fn().mockResolvedValue(undefined)} onIssueDelete={vi.fn().mockResolvedValue(true)}
    onLoadComments={vi.fn().mockResolvedValue(undefined)} onCommentAdd={vi.fn().mockResolvedValue(true)}
    onVerifyRun={vi.fn().mockResolvedValue(undefined)} onInspectTrace={onInspectTrace}
  />);

  const traceBtn = screen.getByRole("button", { name: /展开执行追踪瀑布流（Trace）/ });
  expect(traceBtn.className).toContain("primary");
  fireEvent.click(traceBtn);
  expect(onInspectTrace).toHaveBeenCalledWith("iss-trace-1");
});

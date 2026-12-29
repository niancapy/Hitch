import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  HitchRpcClient,
  type DiffFile,
  type MeshResourceDashboard,
  type NodeQuotaSummary,
  type NodeSettingsSnapshot,
  type PermissionRequest,
  type ProjectSummary,
  type TraceWaterfall,
  type UiSurfacePreferences,
  type WorkerProfile,
} from "@hitch/protocol";
import {
  AnnotateDiffView,
  ComparisonDiff,
  Dialog,
  HandoffDialog,
  Inbox,
  QuotaPanel,
  RemoteHosts,
  ResourceDashboardPanel,
  Settings,
  TraceWaterfallPanel,
  WorkerProfilesPanel,
  type InboxAlertItem,
} from "../src";

const EMOJI_OR_SYMBOL_ICON_RE = /[\u{2300}-\u{23FF}\u{25A0}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const nodes = [
  { id: "linux-dev", name: "Linux-DevBox", online: true, os: "linux-x86_64", version: "0.6.0", latency: 12 },
  { id: "win-pc", name: "Windows-PC", online: true, os: "windows-x86_64", version: "0.6.0", latency: 24 },
];

const profiles: WorkerProfile[] = [
  {
    profile_id: "prof-coder",
    name: "Rust-Coder",
    description: "Primary Rust profile",
    primary_adapter: { slot: "codex" },
    default_node_id: "linux-dev",
    default_model: "o3",
    default_effort: "high",
    system_prompt_prefix: null,
    max_turn_budget_usd: 3,
    updated_at_ms: 1,
    fallback_chain: [],
  },
];

const project: ProjectSummary = {
  project_id: "proj-1",
  name: "Hitch v2",
  conventions_path: "AGENTS.md",
  max_auto_cycles: 3,
  verify_commands: ["pnpm verify"],
  mount_count: 1,
  active_issue_count: 2,
  last_hlc_key: "1",
};

const diffFiles: DiffFile[] = [
  {
    old_path: "src/app.ts",
    new_path: "src/app.ts",
    binary: false,
    hunks: [
      {
        header: "@@ -1,2 +1,3 @@",
        old_start: 1,
        old_lines: 2,
        new_start: 1,
        new_lines: 3,
        lines: [
          { old_line: 1, new_line: null, kind: "deletion", content: "const oldVal = 1;" },
          { old_line: null, new_line: 1, kind: "addition", content: "const newVal = 2;" },
          { old_line: null, new_line: 2, kind: "addition", content: "export { newVal };" },
          { old_line: 2, new_line: 3, kind: "context", content: "console.log(ok);" },
        ],
      },
    ],
  },
];

const prefs: UiSurfacePreferences = {
  default_worker_surface: "chat",
  auto_open_project_shell: false,
  remember_last_launch_choice_per_project: true,
  terminal_font_family: "JetBrains Mono",
  terminal_font_size: 13,
  terminal_line_height: 1.3,
  terminal_copy_on_select: false,
};

const snapshot: NodeSettingsSnapshot = {
  node_id: "linux-dev",
  display_name: "Linux-DevBox",
  os_arch: "linux-x86_64",
  daemon_version: "0.6.0",
  config_revision: 5,
  worktree_root: "/srv/worktrees",
  daily_api_cap_usd: 25,
  today_api_spent_usd: 21,
  enable_os_sandbox: true,
  auto_allow_command_prefixes: [],
  agent_configs: [
    {
      adapter: { slot: "codex" },
      label: "Codex",
      enabled: true,
      binary_path: null,
      default_model: "o3",
      default_effort: "high",
      default_provider: null,
      args: [],
      extra_env: {},
      opens_as: "follow_default",
      tui_command: null,
      tui_extra_args: [],
    },
  ],
  agent_probes: [],
  builtin_pi_providers: [],
};

function assertCleanIconsAndNoEmoji(root: HTMLElement) {
  expect(EMOJI_OR_SYMBOL_ICON_RE.test(root.textContent ?? "")).toBe(false);
  const svgs = Array.from(root.querySelectorAll("svg"));
  expect(svgs.length).toBeGreaterThan(0);
  for (const svg of svgs) {
    if (svg.classList.contains("hitch-logo")) continue;
    expect(svg.classList.contains("hitch-icon")).toBe(true);
    expect(svg.getAttribute("stroke-width")).toBe("1.5");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
  }
}

it("Inbox supports interactive type filtering with unread counts and clean SVG icons", () => {
  const perm: PermissionRequest = {
    request_id: "req-1",
    node_id: "linux-dev",
    thread_id: "th-1",
    turn_id: "t-1",
    tool_name: "WriteFile",
    summary: "write config",
    options: ["allow_once", "reject_once"],
    created_at_ms: 1,
  };
  const alerts: InboxAlertItem[] = [
    {
      kind: "loop_halted",
      issue_id: "iss-h",
      project_id: "proj-1",
      title: "Halted Task",
      auto_retry_count: 3,
      reason: "gate failed 3 times",
      created_at_ms: 2,
    },
    {
      kind: "review_ready",
      issue_id: "iss-r",
      project_id: "proj-1",
      title: "Ready Task",
      verify_receipt: null,
      created_at_ms: 3,
    },
  ];

  const { container } = render(
    <Inbox
      requests={[perm]}
      threads={[]}
      drafts={{}}
      onDraft={vi.fn()}
      onResolve={vi.fn()}
      onCancel={vi.fn()}
      busy={false}
      alerts={alerts}
      projects={[project]}
      nodes={nodes}
      onJumpToIssue={vi.fn()}
    />,
  );

  // Legacy board alerts (loop_halted / review_ready) are excluded from filters and counts
  expect(screen.queryByRole("button", { name: /返工熔断/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /门禁待放行/ })).toBeNull();
  expect(screen.queryByText("Halted Task")).toBeNull();
  expect(screen.queryByText("Ready Task")).toBeNull();

  // Filter to only permissions
  fireEvent.click(screen.getByRole("button", { name: /权限审批 1/ }));
  expect(screen.getByText("WriteFile")).toBeTruthy();

  // Back to all (count only reflects active permissions)
  fireEvent.click(screen.getByRole("button", { name: /全部 1/ }));
  expect(screen.getByText("WriteFile")).toBeTruthy();
  assertCleanIconsAndNoEmoji(container);
});

it("ResourceDashboardPanel & QuotaPanel apply three-tier budget progress bars (normal / >=80% warning / over-budget)", () => {
  const dashboard: MeshResourceDashboard = {
    utc_date: "2026-12-25",
    total_spent_usd: 26,
    total_spent_micros: 26_000_000,
    online_nodes: 2,
    total_nodes: 2,
    alert_slots: [],
    nodes: [
      {
        node_id: "linux-dev",
        display_name: "Linux-DevBox",
        online: true,
        utc_date: "2026-12-25",
        daily_cap_usd: 20,
        today_spent_usd: 17, // 85% -> warning tier
        spent_micros: 17_000_000,
        cap_micros: 20_000_000,
        budget_reached: false,
        cost_entries: [],
        cooldowns: [],
        workload: { active_threads: 2, running_workers: 1, open_issues: 3 },
      },
      {
        node_id: "win-pc",
        display_name: "Windows-PC",
        online: true,
        utc_date: "2026-12-25",
        daily_cap_usd: 10,
        today_spent_usd: 10, // 100% -> over-budget
        spent_micros: 10_000_000,
        cap_micros: 10_000_000,
        budget_reached: true,
        cost_entries: [],
        cooldowns: [],
        workload: { active_threads: 0, running_workers: 0, open_issues: 1 },
      },
    ],
  };

  const { container } = render(
    <ResourceDashboardPanel dashboard={dashboard} loading={false} onLoad={vi.fn()} />,
  );

  const linuxBar = screen.getByLabelText("Linux-DevBox 日预算进度");
  expect(linuxBar.className).toContain("near-budget");
  expect(screen.getByText("预算预警 85%")).toBeTruthy();

  const winBar = screen.getByLabelText("Windows-PC 日预算进度");
  expect(winBar.className).toContain("over-budget");
  assertCleanIconsAndNoEmoji(container);

  cleanup();
  const quota: NodeQuotaSummary = {
    node_id: "linux-dev",
    cooldowns: [],
    budget: {
      node_id: "linux-dev",
      utc_date: "2026-12-25",
      today_spent_usd: 8.5,
      daily_cap_usd: 10,
      budget_reached: false,
      entries: [],
    },
  };
  const qView = render(<QuotaPanel quota={quota} busy={false} onClear={vi.fn()} />);
  expect(screen.getByLabelText("每日 API 花费").className).toContain("near-budget");
  expect(screen.getByText("预警 85%")).toBeTruthy();
  assertCleanIconsAndNoEmoji(qView.container);
});

it("ComparisonDiff, AnnotateDiffView, TraceWaterfallPanel, Settings, WorkerProfiles, RemoteHosts and Dialog render with zero emojis and full a11y", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

  // 1. ComparisonDiff
  const comparison = render(<ComparisonDiff files={diffFiles} onRefresh={vi.fn()} />);
  expect(screen.getAllByText("+2").length).toBeGreaterThanOrEqual(2);
  expect(screen.getAllByText("−1").length).toBeGreaterThanOrEqual(2);
  assertCleanIconsAndNoEmoji(comparison.container);
  cleanup();

  // 2. AnnotateDiffView
  const diffView = render(
    <AnnotateDiffView
      files={diffFiles}
      target={{ thread_id: "th-1", turn_id: "turn-1", git_tree_oid: "HEAD" }}
      draft={{ annotations: [], summary: "" }}
      onDraft={vi.fn()}
      onRefresh={vi.fn()}
      onSubmitReviewBatch={vi.fn()}
    />,
  );
  expect(screen.getByText("+2")).toBeTruthy();
  expect(screen.getByText("−1")).toBeTruthy();
  assertCleanIconsAndNoEmoji(diffView.container);
  cleanup();

  // 3. TraceWaterfallPanel
  const wf: TraceWaterfall = {
    trace_id: "tr-w2",
    issue_id: "iss-1",
    started_at_ms: 0,
    ended_at_ms: 1000,
    total_duration_ms: 1000,
    nodes_involved: ["linux-dev"],
    spans: [
      {
        span_id: "sp-1",
        parent_span_id: null,
        node_id: "linux-dev",
        kind: "worker_run",
        label: "Build Web",
        adapter: { slot: "codex" },
        status: "ok",
        started_at_ms: 0,
        ended_at_ms: 1000,
        duration_ms: 1000,
        detail: "clean build",
      },
    ],
  };
  const traceView = render(
    <TraceWaterfallPanel waterfall={wf} nodes={nodes} loading={false} onQuery={vi.fn()} />,
  );
  assertCleanIconsAndNoEmoji(traceView.container);
  cleanup();

  // 4. Settings (section filtering + appearance/shortcuts) + WorkerProfiles
  const onToggleTheme = vi.fn();
  const settingsView = render(
    <Settings
      snapshot={snapshot}
      localNodeId="linux-dev"
      section="appearance"
      dark={false}
      onToggleTheme={onToggleTheme}
      prefs={prefs}
      onSavePrefs={vi.fn()}
      onPatch={vi.fn()}
      onSave={vi.fn()}
      onProbe={vi.fn()}
      onRefresh={vi.fn()}
      busy={false}
    />,
  );
  expect(screen.getByText("外观与快捷键")).toBeTruthy();
  expect(screen.getByText("Ctrl K")).toBeTruthy();
  expect(screen.queryByText("工作区与每日预算上限")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /切换深色主题/ }));
  expect(onToggleTheme).toHaveBeenCalledTimes(1);
  assertCleanIconsAndNoEmoji(settingsView.container);
  cleanup();

  const profilesView = render(
    <WorkerProfilesPanel
      profiles={profiles}
      nodes={nodes}
      busy={false}
      onSave={vi.fn().mockResolvedValue(true)}
      onDelete={vi.fn().mockResolvedValue(true)}
    />,
  );
  assertCleanIconsAndNoEmoji(profilesView.container);
  cleanup();

  // 5. RemoteHosts
  const hostsView = render(
    <RemoteHosts
      client={new HitchRpcClient("ws://test")}
      hosts={{
        local_node_id: "linux-dev",
        local_display_name: "Linux-DevBox",
        servers: [],
        ssh_targets: [],
      }}
      busy={false}
      run={vi.fn().mockResolvedValue(true)}
      refresh={vi.fn().mockResolvedValue(undefined)}
      bootstrap={{}}
      connect={vi.fn()}
      onManage={vi.fn()}
      onTerminal={vi.fn()}
    />,
  );
  assertCleanIconsAndNoEmoji(hostsView.container);
  cleanup();

  // 6. Dialog & HandoffDialog keyboard Escape + role="dialog"
  const onClose = vi.fn();
  render(
    <HandoffDialog
      profiles={profiles}
      nodes={nodes}
      current={snapshot}
      busy={false}
      error=""
      onLoadNode={vi.fn()}
      onClose={onClose}
      onSubmit={vi.fn()}
    />,
  );
  const dialog = screen.getByRole("dialog");
  assertCleanIconsAndNoEmoji(dialog);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(onClose).toHaveBeenCalledTimes(1);
  cleanup();

  const onOpenChange = vi.fn();
  render(
    <Dialog open title="测试模态框" onOpenChange={onOpenChange}>
      <p>内容</p>
    </Dialog>,
  );
  const modal = screen.getByRole("dialog");
  assertCleanIconsAndNoEmoji(modal);
  fireEvent.keyDown(modal, { key: "Escape" });
  expect(onOpenChange).toHaveBeenCalledWith(false);
});

async function readUiCoreCss(relPath: string): Promise<string> {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const { readFileSync } = await import(/* @vite-ignore */ fsMod) as {
    readFileSync: (path: string, encoding: "utf8") => string;
  };
  const { resolve } = await import(/* @vite-ignore */ pathMod) as {
    resolve: (...segments: string[]) => string;
  };
  const baseDir = (import.meta as unknown as { dirname?: string }).dirname ?? ".";
  return readFileSync(resolve(baseDir, relPath), "utf8");
}

it("P1-1 & P1-2: protects imported component button specificity against .btn cascade and clips long badges", async () => {
  const [stylesCss, observabilityCss] = await Promise.all([
    readUiCoreCss("../src/styles.css"),
    readUiCoreCss("../src/components/observability.css"),
  ]);

  expect(observabilityCss).toMatch(/\.btn\.trace-node-pill\s*\{[\s\S]*?border-radius:\s*999px/);
  expect(observabilityCss).toMatch(/\.btn\.trace-node-pill\[aria-pressed="true"\]\s*\{/);
  expect(observabilityCss).toMatch(/\.btn\.trace-toggle\s*\{[\s\S]*?justify-content:\s*flex-start[\s\S]*?text-align:\s*left/);

  expect(stylesCss).toMatch(/\.badge\s*\{[\s\S]*?max-width:\s*100%[\s\S]*?overflow:\s*hidden[\s\S]*?text-overflow:\s*ellipsis/);
});

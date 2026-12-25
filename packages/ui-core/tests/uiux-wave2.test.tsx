import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  HitchRpcClient,
  type ArenaSession,
  type BoardIssue,
  type BotMindDocuments,
  type BotRecord,
  type DiffFile,
  type MeshResourceDashboard,
  type NodeQuotaSummary,
  type NodeSettingsSnapshot,
  type PermissionRequest,
  type ProjectMount,
  type ProjectSummary,
  type ProjectTakeover,
  type TraceWaterfall,
  type UiSurfacePreferences,
  type WorkerProfile,
} from "@hitch/protocol";
import {
  AnnotateDiffView,
  ArenaPanel,
  BoardWorkbench,
  BotStudioPanel,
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

const mounts: ProjectMount[] = [
  {
    mount_id: "mnt-1",
    project_id: "proj-1",
    node_id: "linux-dev",
    role: "primary-dev",
    local_path: "/srv/hitch",
    strategy_kind: "git_worktree",
    worktree_include: [],
    setup_commands: [],
    verify_commands: ["cargo test"],
    last_hlc_key: "1",
    deleted: false,
  },
];

const issues: BoardIssue[] = [
  {
    issue_id: "iss-1",
    project_id: "proj-1",
    parent_issue_id: null,
    title: "Wave 2 Visual Polish",
    description_md: "Unify workbenches",
    column_state: "in_review",
    target_mount_id: "mnt-1",
    blocked_by: [],
    assigned_profile: "prof-coder",
    auto_retry_count: 0,
    verify_receipt: {
      mount_id: "mnt-1",
      executed_on_node: "linux-dev",
      git_tree_oid: "1234567890abcdef",
      commands_run: ["pnpm verify"],
      exit_code: 0,
      duration_ms: 1200,
      stderr_tail: null,
    },
    last_hlc_key: "1",
    deleted: false,
  },
];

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

it("BoardWorkbench supports column quick-create preselection and renders clean 1.5px SVG icons", () => {
  const { container } = render(
    <BoardWorkbench
      projects={[project]}
      mounts={mounts}
      issues={issues}
      nodes={nodes}
      profiles={profiles}
      commentsByIssue={{}}
      artifactsByIssue={{}}
      selectedProjectId="proj-1"
      selectedIssueId="iss-1"
      onSelectProject={vi.fn()}
      onSelectIssue={vi.fn()}
      busy={false}
      onProjectUpsert={vi.fn().mockResolvedValue(true)}
      onProjectDelete={vi.fn().mockResolvedValue(true)}
      onMountUpsert={vi.fn().mockResolvedValue(true)}
      onMountDelete={vi.fn().mockResolvedValue(true)}
      onIssueCreate={vi.fn().mockResolvedValue(undefined)}
      onIssueUpdate={vi.fn().mockResolvedValue(undefined)}
      onIssueMove={vi.fn().mockResolvedValue(undefined)}
      onIssueDelete={vi.fn().mockResolvedValue(true)}
      onLoadComments={vi.fn().mockResolvedValue(undefined)}
      onCommentAdd={vi.fn().mockResolvedValue(true)}
      onVerifyRun={vi.fn().mockResolvedValue(undefined)}
      onInspectTrace={vi.fn()}
    />,
  );

  // Column header "+" pre-selects that column in IssueForm
  fireEvent.click(screen.getByRole("button", { name: "在 InProgress 新建卡片" }));
  expect((screen.getByLabelText("初始列") as HTMLSelectElement).value).toBe("in_progress");
  assertCleanIconsAndNoEmoji(container);
});

it("BotStudioPanel switches focused sub-tabs and tracks unsaved SOUL/MEMORY dirty state", async () => {
  const bot: BotRecord = {
    bot_id: "bot-1",
    name: "Lead-Bot",
    host_node_id: "linux-dev",
    visible_nodes: ["linux-dev", "win-pc"],
    default_profile: "prof-coder",
    soul_sha256: "aaaa1111bbbb",
    memory_sha256: "cccc2222dddd",
    home_thread_id: null,
    sleep_status: "awake",
    last_active_at_ms: 100,
    last_hlc_key: "1",
    deleted: false,
  };
  const takeover: ProjectTakeover = {
    takeover_id: "tk-1",
    project_id: "proj-1",
    bot_id: "bot-1",
    role: "lead",
    autonomy_mode: "supervised",
    allowed_profiles: ["prof-coder"],
    active: true,
    last_hlc_key: "1",
  };
  const docs: BotMindDocuments = {
    bot_id: "bot-1",
    soul_md: "# Soul",
    memory_md: "# Memory",
    soul_sha256: "aaaa1111bbbb",
    memory_sha256: "cccc2222dddd",
  };

  const { container } = render(
    <BotStudioPanel
      bots={[bot]}
      nodes={nodes}
      profiles={profiles}
      projects={[project]}
      takeovers={[takeover]}
      busy={false}
      onBotUpsert={vi.fn().mockResolvedValue(undefined)}
      onBotDelete={vi.fn().mockResolvedValue(true)}
      onBotWake={vi.fn().mockResolvedValue(true)}
      onBotSleep={vi.fn().mockResolvedValue(true)}
      onMindGet={vi.fn().mockResolvedValue(docs)}
      onMindPut={vi.fn().mockResolvedValue(docs)}
      onTakeoverBind={vi.fn().mockResolvedValue(true)}
      onTakeoverUnbind={vi.fn().mockResolvedValue(true)}
    />,
  );
  await act(async () => { await Promise.resolve(); });

  // Takeover count badge in fleet list
  expect(screen.getByText("接管 1")).toBeTruthy();

  // Switch to SOUL / MEMORY focused tab and trigger dirty indicator
  fireEvent.click(screen.getByRole("button", { name: "SOUL / MEMORY 记忆编辑" }));
  expect(screen.queryByRole("heading", { name: "工程接管（Project Takeovers）" })).toBeNull();
  fireEvent.change(screen.getByLabelText("SOUL.md"), { target: { value: "# Updated Soul" } });
  expect(screen.getByText("未保存更改")).toBeTruthy();

  // Switch to permissions tab
  fireEvent.click(screen.getByRole("button", { name: "可见节点与 Profile 权限" }));
  expect(screen.getByRole("region", { name: "可见节点与 Profile 权限" })).toBeTruthy();
  assertCleanIconsAndNoEmoji(container);
});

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

  // Filter to only loop_halted
  fireEvent.click(screen.getByRole("button", { name: /返工熔断 1/ }));
  expect(screen.getByText("Halted Task")).toBeTruthy();
  expect(screen.queryByText("WriteFile")).toBeNull();
  expect(screen.queryByText("Ready Task")).toBeNull();

  // Filter to only permissions
  fireEvent.click(screen.getByRole("button", { name: /权限审批 1/ }));
  expect(screen.getByText("WriteFile")).toBeTruthy();
  expect(screen.queryByText("Halted Task")).toBeNull();

  // Back to all
  fireEvent.click(screen.getByRole("button", { name: /全部 3/ }));
  expect(screen.getByText("Ready Task")).toBeTruthy();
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

it("ArenaPanel, ComparisonDiff, AnnotateDiffView, TraceWaterfallPanel, Settings, WorkerProfiles, RemoteHosts and Dialog render with zero emojis and full a11y", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

  // 1. Arena + ComparisonDiff
  const arena: ArenaSession = {
    arena_id: "ar-1",
    title: "Refactor CSS",
    prompt: "Unify workbenches",
    source_repo_path: "/repo",
    base_ref: "HEAD",
    adopted_candidate_id: null,
    created_at_ms: 1,
    updated_at_ms: 2,
    candidates: [
      {
        candidate_id: "c1",
        profile_id: null,
        label: "Codex-High",
        node_id: "linux-dev",
        adapter: { slot: "codex" },
        model: "o3",
        effort: "high",
        thread_id: "th-c1",
        worktree_path: "/wt/1",
        status: "completed",
        summary: "Clean refactor",
        error: null,
      },
      {
        candidate_id: "c2",
        profile_id: null,
        label: "Claude-Sonnet",
        node_id: "win-pc",
        adapter: { slot: "claude" },
        model: "sonnet-4",
        effort: "medium",
        thread_id: "th-c2",
        worktree_path: "/wt/2",
        status: "completed",
        summary: "Minimal patch",
        error: null,
      },
    ],
  };
  const arenaView = render(
    <ArenaPanel
      nodes={nodes}
      profiles={profiles}
      arenas={[arena]}
      busy={false}
      onCreate={vi.fn().mockResolvedValue(undefined)}
      onAdopt={vi.fn()}
      onDiscard={vi.fn()}
      renderDiff={() => <ComparisonDiff files={diffFiles} onRefresh={vi.fn()} />}
    />,
  );
  expect(screen.getAllByText("+2").length).toBeGreaterThanOrEqual(2);
  expect(screen.getAllByText("−1").length).toBeGreaterThanOrEqual(2);
  assertCleanIconsAndNoEmoji(arenaView.container);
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

it("P1-1 & P1-2: protects imported component button specificity against .btn cascade and clips long Kanban badges", async () => {
  const [stylesCss, workbenchesCss, observabilityCss] = await Promise.all([
    readUiCoreCss("../src/styles.css"),
    readUiCoreCss("../src/components/workbenches.css"),
    readUiCoreCss("../src/components/observability.css"),
  ]);

  // P1-1: imported component button classes must use .btn.<class> to outrank styles.css .btn
  expect(workbenchesCss).toMatch(/\.btn\.bot-item\s*\{/);
  expect(workbenchesCss).toMatch(/\.btn\.bot-item\[aria-pressed="true"\]\s*\{/);
  expect(workbenchesCss).toMatch(/\.btn\.kanban-col-add\s*\{/);
  expect(workbenchesCss).toMatch(/\.btn\.wb-subtab\s*\{/);
  expect(workbenchesCss).toMatch(/\.btn\.wb-subtab\[aria-pressed="true"\]\s*\{/);
  expect(workbenchesCss).toMatch(/\.bot-item\s+\.meta[\s\S]*?text-overflow:\s*ellipsis/);

  expect(observabilityCss).toMatch(/\.btn\.trace-node-pill\s*\{[\s\S]*?border-radius:\s*999px/);
  expect(observabilityCss).toMatch(/\.btn\.trace-node-pill\[aria-pressed="true"\]\s*\{/);
  expect(observabilityCss).toMatch(/\.btn\.trace-toggle\s*\{[\s\S]*?justify-content:\s*flex-start[\s\S]*?text-align:\s*left/);

  // P1-2: kanban-card and badge overflow clipping rules
  expect(workbenchesCss).toMatch(/\.kanban-card\s*\{[\s\S]*?min-width:\s*0[\s\S]*?overflow:\s*hidden/);
  expect(stylesCss).toMatch(/\.badge\s*\{[\s\S]*?max-width:\s*100%[\s\S]*?overflow:\s*hidden[\s\S]*?text-overflow:\s*ellipsis/);
});

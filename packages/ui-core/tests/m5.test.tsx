import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  BoardComment, BoardIssue, BoardIssueMoveResult, BotMindDocuments, BotRecord,
  PermissionRequest, ProjectMount, ProjectSummary, ProjectTakeover, RunArtifact,
  VerifyGateReceipt, WorkerProfile,
} from "@hitch/protocol";
import { BoardWorkbench, BotStudioPanel, Inbox, type InboxAlertItem } from "../src";

const nodes = [
  { id: "linux-dev", name: "Linux-DevBox", online: true },
  { id: "win-pc", name: "Windows-PC", online: true },
  { id: "spec-box", name: "Spec-Archive", online: false },
];

const profiles: WorkerProfile[] = [
  {
    profile_id: "prof-coder", name: "Rust-Coder", description: "Main coder",
    primary_adapter: { slot: "codex" }, default_node_id: "linux-dev",
    default_model: "o3", default_effort: "high", system_prompt_prefix: null,
    max_turn_budget_usd: 2, updated_at_ms: 1, fallback_chain: [],
  },
  {
    profile_id: "prof-reviewer", name: "Strict-Reviewer", description: "Gate reviewer",
    primary_adapter: { slot: "claude" }, default_node_id: "win-pc",
    default_model: null, default_effort: null, system_prompt_prefix: null,
    max_turn_budget_usd: null, updated_at_ms: 2, fallback_chain: [],
  },
];

const project: ProjectSummary = {
  project_id: "proj-1", name: "Hitch v2", conventions_path: "AGENTS.md",
  max_auto_cycles: 3, verify_commands: ["cargo test --workspace", "pnpm -r typecheck"],
  mount_count: 2, active_issue_count: 3, last_hlc_key: "1",
};

const mounts: ProjectMount[] = [
  {
    mount_id: "mnt-linux", project_id: "proj-1", node_id: "linux-dev", role: "primary-dev",
    local_path: "/srv/hitch", strategy_kind: "git_worktree",
    worktree_include: [".env.local"], setup_commands: ["pnpm install"],
    verify_commands: ["cargo test"], last_hlc_key: "1", deleted: false,
  },
  {
    mount_id: "mnt-win", project_id: "proj-1", node_id: "win-pc", role: "windows-debug",
    local_path: "E:\\WorkSpace\\Hitch", strategy_kind: "in_place_exclusive",
    worktree_include: [], setup_commands: [],
    verify_commands: ["cargo test -p hitchd-pty"], last_hlc_key: "2", deleted: false,
  },
];

const receiptOk: VerifyGateReceipt = {
  mount_id: "mnt-linux", executed_on_node: "linux-dev",
  git_tree_oid: "abcdef1234567890fedcba", commands_run: ["cargo test", "pnpm -r typecheck"],
  exit_code: 0, duration_ms: 1420, stderr_tail: null,
};

const receiptFail: VerifyGateReceipt = {
  mount_id: "mnt-linux", executed_on_node: "linux-dev",
  git_tree_oid: "deadbeef99887766554433", commands_run: ["cargo test"],
  exit_code: 101, duration_ms: 890, stderr_tail: "test gate_rejects_dirty_tree ... FAILED",
};

const issues: BoardIssue[] = [
  {
    issue_id: "iss-parent", project_id: "proj-1", parent_issue_id: null,
    title: "Epic: M5 Workbenches", description_md: "Deliver all 4 workbenches",
    column_state: "in_review", target_mount_id: "mnt-linux", blocked_by: [],
    assigned_profile: "prof-coder", auto_retry_count: 0, verify_receipt: receiptOk,
    last_hlc_key: "1", deleted: false,
  },
  {
    issue_id: "iss-inprog", project_id: "proj-1", parent_issue_id: "iss-parent",
    title: "Implement verify gate UI", description_md: "Show receipt & stderr tail",
    column_state: "in_progress", target_mount_id: "mnt-linux", blocked_by: [],
    assigned_profile: "prof-coder", auto_retry_count: 2, verify_receipt: null,
    last_hlc_key: "2", deleted: false,
  },
  {
    issue_id: "iss-halted", project_id: "proj-1", parent_issue_id: "iss-parent",
    title: "Fix ConPTY race", description_md: "Rework halted after 3 tries",
    column_state: "blocked", target_mount_id: "mnt-win", blocked_by: ["iss-parent"],
    assigned_profile: "prof-reviewer", auto_retry_count: 3, verify_receipt: receiptFail,
    last_hlc_key: "3", deleted: false,
  },
];

const artifact: RunArtifact = {
  artifact_id: "art-img-1", issue_id: "iss-inprog", thread_id: null,
  origin_node_id: "linux-dev", file_name: "kanban-preview.png", mime_type: "image/png",
  byte_size: 2048, sha256_hex: "1234567890abcdef1234567890abcdef", created_at_ms: 1000,
};

const comment: BoardComment = {
  comment_id: "cmt-1", issue_id: "iss-inprog", author_kind: "human", author_id: "Alice",
  is_steer: true, body_md: "Keep draft state untouched", artifact_ids: ["art-img-1"], created_at_ms: 2000,
};

afterEach(cleanup);

it("renders multi-mounts matrix, 6 Kanban columns, gate failure/loop-halted, bypass, Ship & Done and Steer with artifacts", async () => {
  const onProjectUpsert = vi.fn().mockResolvedValue(true);
  const onMountUpsert = vi.fn().mockResolvedValue(true);
  const onIssueCreate = vi.fn().mockResolvedValue({ ...issues[0], issue_id: "iss-new", title: "New Task", column_state: "todo" });
  const onIssueMove = vi.fn();
  const onVerifyRun = vi.fn().mockResolvedValue(receiptOk);
  const onCommentAdd = vi.fn().mockResolvedValue(true);
  const onLoadComments = vi.fn().mockResolvedValue(undefined);
  const onLoadArtifacts = vi.fn().mockResolvedValue(undefined);
  let selectedIssueId = "";
  const onSelectIssue = vi.fn((id: string) => { selectedIssueId = id; });

  const baseProps = {
    projects: [project], mounts, issues, nodes, profiles,
    commentsByIssue: { "iss-inprog": [comment] },
    artifactsByIssue: { "iss-inprog": [artifact] },
    selectedProjectId: "proj-1", selectedIssueId,
    onSelectProject: vi.fn(), onSelectIssue, busy: false,
    onProjectUpsert, onProjectDelete: vi.fn().mockResolvedValue(true),
    onMountUpsert, onMountDelete: vi.fn().mockResolvedValue(true),
    onIssueCreate, onIssueUpdate: vi.fn().mockResolvedValue(undefined),
    onIssueMove, onIssueDelete: vi.fn().mockResolvedValue(true),
    onLoadComments, onCommentAdd, onVerifyRun, onLoadArtifacts,
    getArtifactUrl: (a: RunArtifact) => `https://example.test/${a.artifact_id}`,
  };

  const { rerender } = render(<BoardWorkbench {...baseProps} />);

  // Multi-mounts matrix shows both devices, roles, strategies and verify_commands
  expect(screen.getByText("Linux-DevBox")).toBeTruthy();
  expect(screen.getByText("Windows-PC")).toBeTruthy();
  expect(screen.getByText("primary-dev")).toBeTruthy();
  expect(screen.getByText("windows-debug")).toBeTruthy();
  expect(screen.getByText("git_worktree")).toBeTruthy();
  expect(screen.getByText("in_place_exclusive")).toBeTruthy();
  expect(screen.getByText("/srv/hitch")).toBeTruthy();
  expect(screen.getByText("E:\\WorkSpace\\Hitch")).toBeTruthy();

  // 6 Kanban columns rendered
  for (const col of ["Backlog", "Todo", "InProgress", "Blocked", "InReview", "Done"]) {
    expect(screen.getByLabelText(col)).toBeTruthy();
  }
  // Halted badge on blocked issue with auto_retry_count >= 3
  expect(screen.getByText(/Loop Halted（已熔断）/)).toBeTruthy();
  expect(screen.getByText(/前置阻断: Epic: M5 Workbenches/)).toBeTruthy();

  // Create new mount
  fireEvent.click(screen.getByRole("button", { name: /添加挂载点/ }));
  fireEvent.change(screen.getByLabelText("挂载角色"), { target: { value: "readonly-spec" } });
  fireEvent.change(screen.getByLabelText("工作区策略"), { target: { value: "read_only" } });
  fireEvent.change(screen.getByLabelText("本机路径"), { target: { value: "/srv/specs" } });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "保存挂载点" })); });
  expect(onMountUpsert).toHaveBeenCalledWith(expect.objectContaining({
    project_id: "proj-1", role: "readonly-spec", strategy_kind: "read_only", local_path: "/srv/specs",
  }));

  // Select InProgress issue -> test gate failure + loop_halted + Steer + artifacts + manual verify
  fireEvent.click(screen.getByRole("button", { name: "Implement verify gate UI" }));
  expect(onSelectIssue).toHaveBeenCalledWith("iss-inprog");
  rerender(<BoardWorkbench {...baseProps} selectedIssueId="iss-inprog" />);
  expect(onLoadComments).toHaveBeenCalledWith("iss-inprog");
  expect(onLoadArtifacts).toHaveBeenCalledWith("iss-inprog");

  // Existing steer comment & inline image artifact rendered
  expect(screen.getByText("Keep draft state untouched")).toBeTruthy();
  expect(screen.getAllByAltText("kanban-preview.png").length).toBeGreaterThanOrEqual(1);

  const failMove: BoardIssueMoveResult = {
    issue: { ...issues[1]!, column_state: "blocked", auto_retry_count: 3, verify_receipt: receiptFail },
    gate_passed: false, receipt: receiptFail, loop_halted: true, unlocked_issue_ids: [],
  };
  onIssueMove.mockResolvedValueOnce(failMove);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "提交审阅 (InReview)" })); });
  expect(onIssueMove).toHaveBeenCalledWith({ issue_id: "iss-inprog", target_column: "in_review", reason: undefined });
  expect(screen.getByRole("alert").textContent).toContain("已触发 3 次返工熔断");
  expect(screen.getByRole("alert").textContent).toContain("gate_rejects_dirty_tree");

  // Manual verify run updates receipt panel with 10-char git_tree_oid
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /手动运行验证/ })); });
  expect(onVerifyRun).toHaveBeenCalledWith("iss-inprog");
  expect(screen.getByText(/tree: abcdef1234/)).toBeTruthy();

  // Submit Steer comment
  fireEvent.change(screen.getByLabelText("评论或纠偏内容"), { target: { value: "Switch to fast path" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /Steer（运行中纠偏注入）/ }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /发送 Steer 纠偏/ })); });
  expect(onCommentAdd).toHaveBeenCalledWith({
    issue_id: "iss-inprog", author_kind: "human", author_id: "human",
    is_steer: true, body_md: "Switch to fast path", artifact_ids: [],
  });

  // Select halted Blocked issue -> human bypass reset
  rerender(<BoardWorkbench {...baseProps} selectedIssueId="iss-halted" />);
  onIssueMove.mockResolvedValueOnce({
    issue: { ...issues[2]!, column_state: "todo", auto_retry_count: 0 },
    gate_passed: null, receipt: null, loop_halted: false, unlocked_issue_ids: [],
  });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /人工介入重置/ })); });
  expect(onIssueMove).toHaveBeenCalledWith(expect.objectContaining({
    issue_id: "iss-halted", target_column: "todo", bypass_gate_by_human: true,
  }));

  // Select InReview issue -> Ship & Done shows unlocked downstream issues
  rerender(<BoardWorkbench {...baseProps} selectedIssueId="iss-parent" />);
  onIssueMove.mockResolvedValueOnce({
    issue: { ...issues[0]!, column_state: "done" },
    gate_passed: true, receipt: receiptOk, loop_halted: false, unlocked_issue_ids: ["iss-halted"],
  });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /Ship & Done/ })); });
  expect(onIssueMove).toHaveBeenCalledWith({ issue_id: "iss-parent", target_column: "done", reason: undefined });
  expect(screen.getByRole("status").textContent).toContain("已自动解锁下游卡片（1）");
  expect(within(screen.getByRole("status")).getByRole("button", { name: "Fix ConPTY race" })).toBeTruthy();
});

it("manages Bot fleet, visible_nodes fence, Wake/Sleep, SOUL/MEMORY failure retention, and Takeover bind/unbind", async () => {
  const bot: BotRecord = {
    bot_id: "bot-lead", name: "Arch-Lead", host_node_id: "linux-dev",
    visible_nodes: ["linux-dev"], default_profile: "prof-coder",
    soul_sha256: "aaaa1111bbbb2222cccc", memory_sha256: "dddd3333eeee4444ffff",
    home_thread_id: null, sleep_status: "sleeping", last_active_at_ms: 100,
    last_hlc_key: "1", deleted: false,
  };
  const takeover: ProjectTakeover = {
    takeover_id: "tk-1", project_id: "proj-1", bot_id: "bot-lead",
    role: "lead", autonomy_mode: "supervised", allowed_profiles: ["prof-coder"],
    active: true, last_hlc_key: "1",
  };
  const mindDocs: BotMindDocuments = {
    bot_id: "bot-lead", soul_md: "# Initial Soul", memory_md: "# Initial Memory",
    soul_sha256: "aaaa1111bbbb2222cccc", memory_sha256: "dddd3333eeee4444ffff",
  };

  const onBotUpsert = vi.fn().mockResolvedValue({ ...bot, bot_id: "bot-2", name: "Ops-Bot", visible_nodes: ["linux-dev", "win-pc"] });
  const onBotWake = vi.fn().mockResolvedValue(true);
  const onBotSleep = vi.fn().mockResolvedValue(true);
  const onMindGet = vi.fn().mockResolvedValue(mindDocs);
  const onMindPut = vi.fn();
  const onTakeoverBind = vi.fn().mockResolvedValue(true);
  const onTakeoverUnbind = vi.fn().mockResolvedValue(true);

  const props = {
    bots: [bot], nodes, profiles, projects: [project], takeovers: [takeover], busy: false,
    onBotUpsert, onBotDelete: vi.fn().mockResolvedValue(true), onBotWake, onBotSleep,
    onMindGet, onMindPut, onTakeoverBind, onTakeoverUnbind,
  };

  render(<BotStudioPanel {...props} />);
  await act(async () => { await Promise.resolve(); });

  expect(onMindGet).toHaveBeenCalledWith("bot-lead");
  expect(screen.getByText(/SOUL SHA-256: aaaa1111bbbb/)).toBeTruthy();
  expect(screen.getByText(/MEMORY SHA-256: dddd3333eeee/)).toBeTruthy();
  expect((screen.getByLabelText("SOUL.md") as HTMLTextAreaElement).value).toBe("# Initial Soul");

  // Wake button enabled when sleeping, Sleep disabled
  expect((screen.getByRole("button", { name: /休眠/ }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /唤醒/ })); });
  expect(onBotWake).toHaveBeenCalledWith("bot-lead");

  // Edit SOUL.md and simulate save failure -> edited text MUST be preserved and alert shown
  fireEvent.change(screen.getByLabelText("SOUL.md"), { target: { value: "# Updated Soul Draft" } });
  onMindPut.mockResolvedValueOnce(undefined);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /保存 SOUL & MEMORY/ })); });
  expect(screen.getByRole("alert").textContent).toContain("当前编辑内容已保留");
  expect((screen.getByLabelText("SOUL.md") as HTMLTextAreaElement).value).toBe("# Updated Soul Draft");

  // Retry save -> succeeds and updates SHA-256
  onMindPut.mockResolvedValueOnce({
    ...mindDocs, soul_md: "# Updated Soul Draft", soul_sha256: "9999888877776666",
  });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /保存 SOUL & MEMORY/ })); });
  expect(screen.getByText(/SOUL SHA-256: 999988887777/)).toBeTruthy();

  // Unbind existing takeover and bind new takeover with allowed_profiles whitelist
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /解除接管/ })); });
  expect(onTakeoverUnbind).toHaveBeenCalledWith("tk-1");

  fireEvent.change(screen.getByLabelText("自治模式"), { target: { value: "autonomous" } });
  const whitelist = within(screen.getByRole("group", { name: "允许工种白名单" }));
  fireEvent.click(whitelist.getByRole("checkbox", { name: "Strict-Reviewer" }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /接管工程 \/ 换帅绑定/ })); });
  expect(onTakeoverBind).toHaveBeenCalledWith({
    takeover_id: null, project_id: "proj-1", bot_id: "bot-lead",
    role: "lead", autonomy_mode: "autonomous", allowed_profiles: ["prof-reviewer"],
  });

  // Create a new Bot with visible_nodes fence checkboxes
  fireEvent.click(screen.getByRole("button", { name: /新建 Bot/ }));
  fireEvent.change(screen.getByLabelText("Bot 名称"), { target: { value: "Ops-Bot" } });
  const fence = within(screen.getByRole("group", { name: "可见设备围栏" }));
  fireEvent.click(fence.getByRole("checkbox", { name: /Windows-PC/ }));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "保存 Bot" })); });
  expect(onBotUpsert).toHaveBeenCalledWith(expect.objectContaining({
    name: "Ops-Bot", host_node_id: "linux-dev", visible_nodes: ["linux-dev", "win-pc"],
  }));
});

it("renders unified Global Inbox with Permission, LoopHalted and ReviewReady items and jump actions", () => {
  const perm: PermissionRequest = {
    request_id: "req-1", node_id: "linux-dev", thread_id: "th-1", turn_id: "turn-1",
    tool_name: "Bash", summary: "rm -rf build", options: ["allow_once", "reject_once"], created_at_ms: 1,
  };
  const alerts: InboxAlertItem[] = [
    {
      kind: "loop_halted", issue_id: "iss-halted", project_id: "proj-1",
      title: "Fix ConPTY race", auto_retry_count: 3, reason: "cargo test timed out 3x", created_at_ms: 2,
    },
    {
      kind: "review_ready", issue_id: "iss-parent", project_id: "proj-1",
      title: "Epic: M5 Workbenches", verify_receipt: receiptOk, created_at_ms: 3,
    },
  ];
  const onJump = vi.fn();
  const onResolve = vi.fn();

  render(<Inbox
    requests={[perm]} threads={[]} drafts={{}} onDraft={vi.fn()}
    onResolve={onResolve} onCancel={vi.fn()} busy={false}
    alerts={alerts} projects={[project]} nodes={nodes} onJumpToIssue={onJump}
  />);

  expect(screen.getByText("权限审批 1")).toBeTruthy();
  expect(screen.getByText("返工熔断 1")).toBeTruthy();
  expect(screen.getByText("门禁待放行 1")).toBeTruthy();
  expect(screen.getByText("cargo test timed out 3x")).toBeTruthy();
  expect(screen.getByText(/tree: abcdef1234/)).toBeTruthy();

  fireEvent.click(screen.getByRole("button", { name: /跳转到该看板卡片/ }));
  expect(onJump).toHaveBeenCalledWith("proj-1", "iss-halted");

  fireEvent.click(screen.getByRole("button", { name: /前往看板 Ship & Done/ }));
  expect(onJump).toHaveBeenCalledWith("proj-1", "iss-parent");

  fireEvent.click(screen.getByRole("button", { name: "允许本次" }));
  expect(onResolve).toHaveBeenCalledWith({ target_node_id: "linux-dev", request_id: "req-1", decision: "allow_once" });
});

it("respects custom project max_auto_cycles threshold for Loop Halted state and human bypass", async () => {
  const customProject: ProjectSummary = { ...project, max_auto_cycles: 2 };
  const customHalted: BoardIssue = {
    ...issues[2]!, issue_id: "iss-2x", auto_retry_count: 2, column_state: "blocked",
  };
  const onIssueMove = vi.fn().mockResolvedValue({
    issue: { ...customHalted, column_state: "todo", auto_retry_count: 0 },
    gate_passed: null, receipt: null, loop_halted: false, unlocked_issue_ids: [],
  });
  render(<BoardWorkbench
    projects={[customProject]} mounts={mounts} issues={[customHalted]} nodes={nodes} profiles={profiles}
    commentsByIssue={{}} artifactsByIssue={{}} selectedProjectId="proj-1" selectedIssueId="iss-2x"
    onSelectProject={vi.fn()} onSelectIssue={vi.fn()} busy={false}
    onProjectUpsert={vi.fn().mockResolvedValue(true)} onProjectDelete={vi.fn().mockResolvedValue(true)}
    onMountUpsert={vi.fn().mockResolvedValue(true)} onMountDelete={vi.fn().mockResolvedValue(true)}
    onIssueCreate={vi.fn().mockResolvedValue(undefined)} onIssueUpdate={vi.fn().mockResolvedValue(undefined)}
    onIssueMove={onIssueMove} onIssueDelete={vi.fn().mockResolvedValue(true)}
    onLoadComments={vi.fn().mockResolvedValue(undefined)} onCommentAdd={vi.fn().mockResolvedValue(true)}
    onVerifyRun={vi.fn().mockResolvedValue(undefined)}
  />);
  expect(screen.getByText(/Loop Halted（已熔断 · 返工 2 次）/)).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /人工介入重置/ })); });
  expect(onIssueMove).toHaveBeenCalledWith(expect.objectContaining({
    issue_id: "iss-2x", target_column: "todo", bypass_gate_by_human: true,
  }));
});

it("invalidates local verify receipt and move failure alerts when prop updates arrive from board_updated", async () => {
  const targetIssue: BoardIssue = {
    ...issues[1]!,
    column_state: "in_progress",
    auto_retry_count: 2,
    verify_receipt: null,
    last_hlc_key: "2",
  };
  const onIssueMove = vi.fn().mockResolvedValue({
    issue: { ...targetIssue, column_state: "blocked", auto_retry_count: 3, verify_receipt: receiptFail, last_hlc_key: "3" },
    gate_passed: false, receipt: receiptFail, loop_halted: true, unlocked_issue_ids: [],
  } satisfies BoardIssueMoveResult);
  const onVerifyRun = vi.fn().mockResolvedValue(receiptFail);

  const baseProps = {
    projects: [project], mounts, issues: [targetIssue], nodes, profiles,
    commentsByIssue: {}, artifactsByIssue: {},
    selectedProjectId: "proj-1", selectedIssueId: targetIssue.issue_id,
    onSelectProject: vi.fn(), onSelectIssue: vi.fn(), busy: false,
    onProjectUpsert: vi.fn().mockResolvedValue(true), onProjectDelete: vi.fn().mockResolvedValue(true),
    onMountUpsert: vi.fn().mockResolvedValue(true), onMountDelete: vi.fn().mockResolvedValue(true),
    onIssueCreate: vi.fn().mockResolvedValue(undefined), onIssueUpdate: vi.fn().mockResolvedValue(undefined),
    onIssueMove, onIssueDelete: vi.fn().mockResolvedValue(true),
    onLoadComments: vi.fn().mockResolvedValue(undefined), onCommentAdd: vi.fn().mockResolvedValue(true),
    onVerifyRun,
  };

  const { rerender } = render(<BoardWorkbench {...baseProps} />);

  // Trigger gate-failed move + local manual verify failure (exit 101)
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "提交审阅 (InReview)" })); });
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: /手动运行验证/ })); });
  expect(screen.getByRole("alert").textContent).toContain("确定性门禁未通过");
  expect(screen.getByText(/失败 · exit 101/)).toBeTruthy();
  expect(screen.getByText(/tree: deadbeef99/)).toBeTruthy();

  // Authoritative update arrives via props (exit 0 + column_state: 'in_review')
  const updatedIssue: BoardIssue = {
    ...targetIssue,
    column_state: "in_review",
    auto_retry_count: 0,
    verify_receipt: receiptOk,
    last_hlc_key: "4",
  };
  rerender(<BoardWorkbench {...baseProps} issues={[updatedIssue]} />);

  expect(screen.getByText(/通过 · exit 0/)).toBeTruthy();
  expect(screen.getByText(/tree: abcdef1234/)).toBeTruthy();
  expect(screen.queryByText(/失败 · exit 101/)).toBeNull();
  expect(screen.queryByText(/tree: deadbeef99/)).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

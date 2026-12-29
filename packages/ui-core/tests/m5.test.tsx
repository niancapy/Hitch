import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type {
  PermissionRequest, ProjectSummary, VerifyGateReceipt,
} from "@hitch/protocol";
import { Inbox, type InboxAlertItem } from "../src";

const nodes = [
  { id: "linux-dev", name: "Linux-DevBox", online: true },
  { id: "win-pc", name: "Windows-PC", online: true },
  { id: "spec-box", name: "Spec-Archive", online: false },
];

const project: ProjectSummary = {
  project_id: "proj-1", name: "Hitch v2", conventions_path: "AGENTS.md",
  max_auto_cycles: 3, verify_commands: ["cargo test --workspace", "pnpm -r typecheck"],
  mount_count: 2, active_issue_count: 3, last_hlc_key: "1",
};

const receiptOk: VerifyGateReceipt = {
  mount_id: "mnt-linux", executed_on_node: "linux-dev",
  git_tree_oid: "abcdef1234567890fedcba", commands_run: ["cargo test", "pnpm -r typecheck"],
  exit_code: 0, duration_ms: 1420, stderr_tail: null,
};

afterEach(cleanup);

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

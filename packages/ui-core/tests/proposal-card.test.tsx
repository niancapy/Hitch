import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Inbox, ProposalCard, type ProposalItem } from "../src";

afterEach(cleanup);
const base = { proposal_id: "p", thread_id: "t", created_at_ms: 1, bot_id: "owner" };
const proposal: ProposalItem = {
  ...base, kind: "bot_draft_confirm", proposer_bot_id: "owner",
  draft: {
    name: "Editor", host_node_id: "local", default_profile: "dev", default_adapter: { slot: "codex" },
    bindings: [{ node_id: "local", local_path: "/repo" }], soul_md: "Review changes", memory_seed: [],
  },
};

it.each([
  [{ kind: "bot_draft_confirm" }, "确认创建"],
  [{ ...proposal, draft: { ...proposal.draft, bindings: {}, memory_seed: null } }, "确认创建"],
  [{ ...proposal, draft: { ...proposal.draft, bindings: [null], name: {} } }, "确认创建"],
  [{ ...proposal, draft: { ...proposal.draft, memory_seed: ["abc", {}] } }, "确认创建"],
  [{ kind: "takeover_confirm", plan: { project_id: "proj", mounts: [
    { node_id: "local", local_path: "/work", strategy_kind: "read_only", verify_commands: {} },
  ] } }, "确认接管"],
  [{ kind: "takeover_confirm" }, "确认接管"],
  [{ kind: "takeover_confirm", plan: { mounts: {} } }, "确认接管"],
  [{ kind: "takeover_confirm", plan: { mounts: [null, { verify_commands: {} }] } }, "确认接管"],
  [{ kind: "decision_gate", options: {} }, "确认"],
  [{ kind: "decision_gate", options: [null, {}] }, "确认"],
] as const)("disables incomplete proposals %#", (data, label) => {
  const resolve = vi.fn();
  render(<ProposalCard item={{ ...base, ...data } as unknown as ProposalItem} onResolve={resolve} />);
  expect(screen.getByRole("alert").textContent).toContain("提案信息不完整");
  const button = screen.getByRole("button", { name: label });
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(resolve).not.toHaveBeenCalled();
});

it("renders the inline draft and submits only edited fields once", async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const resolve = vi.fn(() => pending);
  const { container } = render(<ProposalCard item={proposal} onResolve={resolve} />);
  for (const text of ["Editor", "local", "/repo", "Codex", "Review changes"]) {
    expect(container.textContent).toContain(text);
  }
  expect(container.textContent).not.toMatch(/\p{Extended_Pictographic}/u);
  fireEvent.click(screen.getByText("微调"));
  fireEvent.change(screen.getByLabelText("名称"), { target: { value: "Reviewer" } });
  const approve = screen.getByRole("button", { name: "确认创建" });
  fireEvent.click(approve);
  fireEvent.click(approve);
  expect(approve.hasAttribute("disabled")).toBe(true);
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(resolve).toHaveBeenCalledWith({ proposal_id: "p", action: "approve", overrides: { name: "Reviewer" } });
  await act(async () => finish());
});

it("shows a decision in Inbox and submits the selected answer", async () => {
  const resolve = vi.fn();
  render(<Inbox requests={[]} threads={[]} busy={false} onDraft={vi.fn()} drafts={{}}
    onResolve={vi.fn()} onCancel={vi.fn()} onResolveProposal={resolve}
    alerts={[{ ...base, kind: "decision_gate", project_id: null, title: "Publish?",
      summary_md: "Choose", options: ["Yes", "No"] }]} />);
  expect(screen.getByText("Publish?")).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Yes" })); });
  expect(resolve).toHaveBeenCalledWith({ proposal_id: "p", action: "approve", option: "Yes" });
});

it("renders the takeover scope and can reject it", async () => {
  const resolve = vi.fn();
  render(<ProposalCard item={{ ...base, kind: "takeover_confirm", plan: {
    project_id: "proj", mounts: [{ node_id: "remote", local_path: "/repo", strategy_kind: "read_only", verify_commands: ["check"] }],
  } }} onResolve={resolve} />);
  expect(screen.getByText(/\/repo/)).toBeTruthy();
  expect(screen.getByText(/check/)).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "拒绝" })); });
  expect(resolve).toHaveBeenCalledWith({ proposal_id: "p", action: "reject" });
});

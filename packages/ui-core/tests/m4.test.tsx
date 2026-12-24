import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ArenaSession, NodeQuotaSummary, WorkerProfile } from "@hitch/protocol";
import { ArenaPanel, HandoffDialog, QuotaPanel, WorkerProfilesPanel } from "../src";

const nodes = [{ id: "lab", name: "Lab", online: true }];
const profile: WorkerProfile = {
  profile_id: "p", name: "Reviewer", description: "", primary_adapter: { slot: "codex" },
  default_node_id: "lab", default_model: "original", default_effort: null, system_prompt_prefix: null,
  max_turn_budget_usd: null, updated_at_ms: 1, fallback_chain: [],
};

afterEach(cleanup);

it("retries only the winner's remaining cleanup and hides the action once clean", () => {
  const onAdopt = vi.fn();
  const arena: ArenaSession = {
    arena_id: "race", title: "Race", prompt: "fix", source_repo_path: "/repo", base_ref: "HEAD",
    adopted_candidate_id: "winner", created_at_ms: 1, updated_at_ms: 2,
    candidates: ["winner", "other"].map(id => ({
      candidate_id: id, profile_id: null, label: id, node_id: "lab", adapter: { slot: "codex" },
      model: null, effort: null, thread_id: id, worktree_path: id === "other" ? "/tree/other" : null,
      status: id === "other" ? "discarded" : "adopted", summary: null, error: null,
    })),
  };
  const props = { profiles: [profile], nodes, busy: false, onAdopt, onCreate: vi.fn(),
    onDiscard: vi.fn(), renderDiff: vi.fn() };
  const { rerender } = render(<ArenaPanel {...props} arenas={[arena]} />);
  expect(screen.getByText("/tree/other")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "重试清理剩余 Worktree" }));
  expect(onAdopt).toHaveBeenCalledWith({ arena_id: "race", candidate_id: "winner" });
  const clean = { ...arena, candidates: arena.candidates.map(c => ({ ...c, worktree_path: null })) };
  rerender(<ArenaPanel {...props} arenas={[clean]} results={{ race: { arena: clean,
    adopted_candidate_id: "winner", applied_files: [], cleaned_worktrees: ["/tree/other"] } }} />);
  expect(screen.queryByText(/重试清理/)).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("已清理 Worktree · 1");
});

it("validates a positive turn budget and preserves custom slots and models when reordering fallbacks", () => {
  const save = vi.fn().mockResolvedValue(false);
  render(<WorkerProfilesPanel profiles={[profile]} nodes={nodes} busy={false} onSave={save} onDelete={vi.fn()} />);
  fireEvent.click(screen.getByText("编辑"));
  const budget = screen.getByLabelText("单轮预算上限（USD）");
  fireEvent.change(budget, { target: { value: "0" } });
  fireEvent.click(screen.getByText("保存工种"));
  expect(screen.getByRole("alert").textContent).toMatch(/正数/);
  expect(save).not.toHaveBeenCalled();
  fireEvent.change(budget, { target: { value: "0.05" } });
  fireEvent.click(screen.getByText("添加备选"));
  fireEvent.click(screen.getByText("添加备选"));
  const second = within(screen.getByRole("group", { name: "备选 2" }));
  fireEvent.change(second.getByLabelText("引擎"), { target: { value: "custom_acp" } });
  fireEvent.change(second.getByLabelText("槽位 ID"), { target: { value: "local-tool" } });
  fireEvent.change(second.getByLabelText("模型"), { target: { value: "fast" } });
  fireEvent.click(second.getByLabelText("上移"));
  fireEvent.click(screen.getByText("保存工种"));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({
    profile_id: "p", default_model: "original", max_turn_budget_usd: 0.05,
    fallback_chain: [
      { adapter: { slot: "custom_acp", slot_id: "local-tool" }, node_id: null, model: "fast", effort: null },
      { adapter: { slot: "codex" }, node_id: null, model: null, effort: null },
    ],
  }));
});

it("shows capped usage, provider breakdown and the exact slot being cleared", () => {
  const onClear = vi.fn();
  const quota: NodeQuotaSummary = {
    node_id: "lab", cooldowns: [{ node_id: "lab", adapter: { slot: "custom_acp", slot_id: "foo" },
      reset_at_ms: 12345678, reason: "rate limited" }],
    budget: { node_id: "lab", utc_date: "2026-12-24", today_spent_usd: 11, daily_cap_usd: 10,
      budget_reached: true, entries: [{ adapter_slot: "codex", provider_name: "example",
        input_tokens: 1000, output_tokens: 450, est_cost_usd: 11 }] },
  };
  const { rerender } = render(<QuotaPanel quota={quota} onClear={onClear} busy={false} />);
  expect(screen.getByText("已达预算上限")).toBeTruthy();
  expect(screen.getByRole("progressbar").getAttribute("max")).toBe("10");
  expect(screen.getByText(/example/).parentElement!.textContent).toMatch(/1000.*450.*11/);
  fireEvent.click(screen.getByText("解除冷却"));
  expect(onClear).toHaveBeenCalledWith({ slot: "custom_acp", slot_id: "foo" });
  rerender(<QuotaPanel quota={{ ...quota, budget: { ...quota.budget, daily_cap_usd: 0, budget_reached: false } }}
    onClear={onClear} busy={false} />);
  expect(screen.getByText(/未设硬顶/)).toBeTruthy();
  expect(screen.queryByRole("progressbar")).toBeNull();
});

it("submits only the selected profile and trimmed handoff instructions", () => {
  const onSubmit = vi.fn();
  render(<HandoffDialog profiles={[profile]} nodes={nodes} current={{ node_id: "lab", agent_configs: [] }}
    busy={false} error="" onSubmit={onSubmit} onClose={vi.fn()} onLoadNode={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("交接补充指令"), { target: { value: "  continue " } });
  fireEvent.click(screen.getByText("开始接力"));
  expect(onSubmit).toHaveBeenCalledWith({ target_profile_id: "p", extra_instruction: "continue" });
});

it("requires two candidates and allows a mixed manual and profile race", () => {
  const create = vi.fn();
  render(<ArenaPanel profiles={[profile]} nodes={nodes} arenas={[]} busy={false}
    onCreate={create} onAdopt={vi.fn()} onDiscard={vi.fn()} renderDiff={vi.fn()} />);
  fireEvent.click(screen.getByText("新建竞技场"));
  fireEvent.change(screen.getByLabelText("标题"), { target: { value: "Race" } });
  fireEvent.change(screen.getByLabelText("任务提示词"), { target: { value: "fix" } });
  fireEvent.change(screen.getByLabelText("源仓库路径"), { target: { value: "/work" } });
  fireEvent.click(screen.getByRole("checkbox", { name: /Reviewer/ }));
  expect((screen.getByText("发起比选") as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText(/至少选择 2/)).toBeTruthy();
  fireEvent.click(screen.getByText("添加候选"));
  fireEvent.change(screen.getByLabelText("候选名称"), { target: { value: "Second" } });
  fireEvent.click(screen.getByText("发起比选"));
  expect(create).toHaveBeenCalledWith({ title: "Race", prompt: "fix", base_ref: "HEAD", source_repo_path: "/work",
    candidates: [{ profile_id: "p" }, { label: "Second", adapter: { slot: "codex" }, node_id: "lab" }] });
});

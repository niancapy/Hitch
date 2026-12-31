import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { NodeQuotaSummary, WorkerProfile } from "@hitch/protocol";
import { HandoffDialog, QuotaPanel, WorkerProfilesPanel } from "../src";

const nodes = [{ id: "lab", name: "Lab", online: true }];
const profile: WorkerProfile = {
  profile_id: "p", name: "Reviewer", description: "", primary_adapter: { slot: "codex" },
  default_node_id: "lab", default_model: "original", default_effort: null, system_prompt_prefix: null,
  max_turn_budget_usd: null, updated_at_ms: 1, fallback_chain: [],
};

afterEach(cleanup);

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
  fireEvent.click(second.getByLabelText("自定义模型 ID"));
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

it("displays Pi engine names while clearing the original slot", () => {
  const onClear = vi.fn();
  const quota: NodeQuotaSummary = {
    node_id: "lab", cooldowns: [{ node_id: "lab", adapter: { slot: "system_pi" },
      reset_at_ms: 12345678, reason: "rate limited" }],
    budget: { node_id: "lab", utc_date: "2026-12-24", today_spent_usd: 1, daily_cap_usd: 1,
      budget_reached: true, entries: [{ adapter_slot: "builtin_pi", provider_name: "example",
        input_tokens: 10, output_tokens: 5, est_cost_usd: 1 }] },
  };
  render(<QuotaPanel quota={quota} onClear={onClear} busy={false} />);
  expect(screen.getByText("Hitch Agent · example")).toBeTruthy();
  expect(screen.getByText("Pi")).toBeTruthy();
  fireEvent.click(screen.getByText("解除冷却"));
  expect(onClear).toHaveBeenCalledWith({ slot: "system_pi" });
});

it("submits only the selected profile and trimmed handoff instructions", () => {
  const onSubmit = vi.fn();
  render(<HandoffDialog profiles={[profile]} nodes={nodes} current={{ node_id: "lab", agent_configs: [] }}
    busy={false} error="" onSubmit={onSubmit} onClose={vi.fn()} onLoadNode={vi.fn()} />);
  fireEvent.change(screen.getByLabelText("交接补充指令"), { target: { value: "  continue " } });
  fireEvent.click(screen.getByText("开始接力"));
  expect(onSubmit).toHaveBeenCalledWith({ target_profile_id: "p", extra_instruction: "continue" });
});

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ThreadEvent } from "@hitch/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { projectVisibleEvents, Timeline } from "../src";

afterEach(cleanup);

function event(seq: number, event_kind: ThreadEvent["event_kind"], payload: ThreadEvent["payload"]): ThreadEvent {
  return { thread_id: "t", turn_id: "turn-1", item_id: null, seq, event_kind, payload, created_at_ms: 1000 };
}

it("projects rollback boundaries in sequence order and retains each current marker and subsequent turn", () => {
  const first = event(1, "user_message", "keep");
  const removed = { ...event(2, "user_message", "remove"), turn_id: "turn-2" };
  const marker = { ...event(3, "rolled_back", {
    kind: "rolled_back", rolled_back_to_turn_id: "turn-2", seq_before_turn: 1, git_tree_oid: "abc",
  }), turn_id: "marker" };
  const next = { ...event(4, "assistant_delta", "new"), turn_id: "turn-3" };
  const replay = [next, removed, marker, first];
  expect(projectVisibleEvents([first, removed, marker])).toEqual([first, marker]);
  expect(projectVisibleEvents([first, removed, { ...marker, event_kind: "turn_completed" }])).toEqual([first, marker]);
  expect(projectVisibleEvents(replay)).toEqual([first, marker, next]);
  expect(replay.map(item => item.seq)).toEqual([4, 2, 3, 1]);
  const reset = event(5, "rolled_back", { kind: "rolled_back", seq_before_turn: 0 });
  expect(projectVisibleEvents([...replay, reset])).toEqual([reset]);
});

it("shows a delivered bot DM without inventing a running turn", () => {
  render(<Timeline busy={false} onRollback={vi.fn()} turnStartedAtMs={1000} events={[
    event(1, "user_message", { channel: "bot_dm", sender_id: "miya", text: "已处理", chain_depth: 4 }),
  ]} />);
  expect(screen.getByText("Bot · miya 已处理")).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
});

it("groups streamed content and shows tools, thoughts and quota failures", () => {
  render(<Timeline busy={false} onRollback={vi.fn()} events={[
    event(1, "thought_delta", { text: "分析" }),
    event(2, "thought_delta", { text: "中" }),
    event(3, "assistant_delta", { text: "Hello " }),
    event(4, "assistant_delta", { text: "world" }),
    event(5, "tool_call", { tool_name: "read" }),
    event(6, "tool_result", { output: "done" }),
    event(7, "turn_failed", { stop_reason: "quota_exhausted", reason: "daily" }),
  ]} />);
  expect(screen.getByText("分析中").closest("details")!.open).toBe(false);
  expect(screen.getByText("Hello world")).toBeTruthy();
  expect(screen.getByText(/工具调用/).textContent).toContain("read");
  expect(screen.getByText(/工具结果/).textContent).toContain("done");
  expect(screen.getByRole("alert").textContent).toContain("配额已耗尽 · daily");
});

it("requires confirmation, sends the turn id and clears rolled-back content on replay", () => {
  const onRollback = vi.fn();
  const events = [
    event(1, "turn_started", { has_checkpoint: true }),
    event(2, "user_message", "before"),
  ];
  const { rerender } = render(<Timeline busy={false} events={events} onRollback={onRollback} />);
  fireEvent.click(screen.getByText("回滚到此轮前"));
  fireEvent.click(screen.getByText("取消"));
  expect(onRollback).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("回滚到此轮前"));
  fireEvent.click(screen.getByText("确认回滚"));
  expect(onRollback).toHaveBeenCalledWith("turn-1");
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(<Timeline busy={false} events={[...events, event(3, "rolled_back", {})]} onRollback={onRollback} />);
  expect(screen.queryByText("before")).toBeNull();
});

it("renders rollback, handoff and touched-file diff entry without a 查看 Trace action", () => {
  const onOpenDiff = vi.fn();
  const onHandoff = vi.fn();
  render(
    <Timeline
      busy={false}
      onRollback={vi.fn()}
      onOpenDiff={onOpenDiff}
      onHandoff={onHandoff}
      events={[
        event(1, "turn_started", { has_checkpoint: true }),
        event(2, "user_message", "edit app"),
        event(3, "tool_call", { tool_name: "edit_file", arguments: { path: "src/app.ts" } }),
        event(4, "turn_completed", { final_text: "updated" }),
      ]}
    />,
  );

  expect(screen.queryByRole("button", { name: /查看 Trace/ })).toBeNull();
  expect(screen.getByRole("button", { name: /回滚到此轮前/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: "从此处换引擎接力" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "src/app.ts" }));
  expect(onOpenDiff).toHaveBeenCalledWith("src/app.ts");
});

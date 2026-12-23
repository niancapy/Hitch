import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ThreadEvent } from "@hitch/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { Timeline } from "../src";

afterEach(cleanup);

function event(seq: number, event_kind: ThreadEvent["event_kind"], payload: ThreadEvent["payload"]): ThreadEvent {
  return { thread_id: "t", turn_id: "turn-1", item_id: null, seq, event_kind, payload, created_at_ms: 1000 };
}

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
  const events = [event(1, "user_message", "before")];
  const { rerender } = render(<Timeline busy={false} events={events} onRollback={onRollback} />);
  fireEvent.click(screen.getByText("回滚到此轮前"));
  fireEvent.click(screen.getByText("取消"));
  expect(onRollback).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("回滚到此轮前"));
  fireEvent.click(screen.getByText("确认回滚"));
  expect(onRollback).toHaveBeenCalledWith("turn-1");
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(<Timeline busy={false} events={[...events, event(2, "rolled_back", {})]} onRollback={onRollback} />);
  expect(screen.queryByText("before")).toBeNull();
});

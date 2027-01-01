import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Composer, Timeline } from "../src";

afterEach(cleanup);

it("sends plain text from Composer without workbench controls or IME submissions", () => {
  const send = vi.fn();
  render(<Composer text="  你好  " onTextChange={vi.fn()} onSendText={send} />);
  const input = screen.getByLabelText("消息");
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(send).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(send).toHaveBeenCalledWith("你好");
  expect(screen.queryByRole("button", { name: "更多操作" })).toBeNull();
});

it("does not offer workspace rollback for read-only timeline projections", () => {
  const event = { thread_id: "home", turn_id: "one", item_id: null, created_at_ms: 1 };
  render(<Timeline busy={false} events={[
    { ...event, seq: 1, event_kind: "turn_started", payload: { has_checkpoint: true } },
    { ...event, seq: 2, event_kind: "turn_completed", payload: { final_text: "已完成" } },
  ]} />);
  expect(screen.getByText("已完成")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "回滚到此轮前" })).toBeNull();
});

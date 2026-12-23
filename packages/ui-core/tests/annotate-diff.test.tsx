import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { DiffFile } from "@hitch/protocol";
import { AnnotateDiffView, type ReviewDraft } from "../src";

const files: DiffFile[] = [
  { old_path: "old.ts", new_path: "new.ts", binary: false, hunks: [{
    header: "@@ -5,2 +5,2 @@", old_start: 5, old_lines: 2, new_start: 5, new_lines: 2,
    lines: [
      { old_line: 5, new_line: null, kind: "deletion", content: "remove" },
      { old_line: null, new_line: 5, kind: "addition", content: "insert" },
      { old_line: 6, new_line: 6, kind: "context", content: "keep" },
    ],
  }] },
  { old_path: null, new_path: "lib/b.ts", binary: false, hunks: [{
    header: "@@ -0,0 +1,2 @@", old_start: 0, old_lines: 0, new_start: 1, new_lines: 2,
    lines: [
      { old_line: null, new_line: 1, kind: "addition", content: "first" },
      { old_line: null, new_line: 2, kind: "addition", content: "second" },
    ],
  }] },
  { old_path: null, new_path: "image.png", binary: true, hunks: [] },
];
const submit = vi.fn();
function Review({ changes = files, initialPath }: { changes?: DiffFile[]; initialPath?: string }) {
  const [draft, setDraft] = useState<ReviewDraft>({ annotations: [], summary: "" });
  return <AnnotateDiffView files={changes} draft={draft} onDraft={setDraft} initialPath={initialPath}
    target={{ thread_id: "thread", turn_id: "turn", git_tree_oid: "tree" }}
    onSubmitReviewBatch={submit} onRefresh={vi.fn()} />;
}

afterEach(() => {
  cleanup();
  submit.mockClear();
});

function comment(value: string) {
  fireEvent.change(screen.getByLabelText("行批注"), { target: { value } });
}

it("opens a terminal file link on the matching change and allows further navigation", () => {
  render(<Review initialPath="lib/b.ts" />);
  expect(screen.getByRole("button", { name: "lib/b.ts" }).getAttribute("aria-pressed")).toBe("true");
  expect(screen.getByText("second")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "new.ts" }));
  expect(screen.getByText("insert")).toBeTruthy();
});

it("reviews renamed old lines, reverse drags and Shift ranges across files", () => {
  render(<Review />);
  fireEvent.click(screen.getByText("remove"));
  comment("old");
  fireEvent.click(screen.getByRole("button", { name: "lib/b.ts" }));
  fireEvent.mouseDown(screen.getByText("second"), { button: 0 });
  fireEvent.mouseEnter(screen.getByText("first"), { buttons: 1 });
  fireEvent.mouseUp(screen.getByText("first"));
  comment("both");
  fireEvent.click(screen.getByText("first"));
  comment("temporary");
  expect(screen.getByText("待发批注 · 3")).toBeTruthy();
  fireEvent.click(screen.getByLabelText("删除批注 3"));
  fireEvent.click(screen.getByLabelText("编辑批注 1"));
  expect(screen.getByDisplayValue("old")).toBeTruthy();
  comment("fix");
  fireEvent.click(screen.getByText("insert"));
  fireEvent.click(screen.getByText("keep"), { shiftKey: true });
  comment("new");
  fireEvent.change(screen.getByLabelText("总评"), { target: { value: "summary" } });
  fireEvent.click(screen.getByText("发送批注打回"));
  expect(submit).toHaveBeenCalledWith({
    thread_id: "thread", turn_id: "turn", git_tree_oid: "tree",
    annotations: [
      { path: "old.ts", side: "old", start_line: 5, end_line: 5, body_md: "fix\n\n总评：summary" },
      { path: "lib/b.ts", side: "new", start_line: 1, end_line: 2, body_md: "both" },
      { path: "new.ts", side: "new", start_line: 5, end_line: 6, body_md: "new" },
    ],
  });
});

it("renders empty and binary changes without line actions", () => {
  const view = render(<Review changes={[]} />);
  expect(screen.getByText("暂无工作区变更")).toBeTruthy();
  view.rerender(<Review />);
  fireEvent.click(screen.getByText("image.png"));
  expect(screen.getByText("二进制文件，无法逐行批注")).toBeTruthy();
  expect(screen.queryByLabelText("行批注")).toBeNull();
  expect(screen.getByText("发送批注打回").closest("button")!.disabled).toBe(true);
});

it("extends onto context on the old side and keeps the draft for incompatible endpoints", () => {
  render(<Review />);
  fireEvent.click(screen.getByText("remove"));
  comment("old side");
  fireEvent.click(screen.getByText("keep"), { shiftKey: true });
  expect(screen.getByText("old.ts · 旧 5–6", { selector: "strong" })).toBeTruthy();
  fireEvent.click(screen.getByText("insert"), { shiftKey: true });
  expect(screen.getByRole("alert").textContent).toContain("分开批注");
  expect(screen.getByDisplayValue("old side")).toBeTruthy();
  fireEvent.click(screen.getByText("发送批注打回"));
  expect(submit).toHaveBeenLastCalledWith({
    thread_id: "thread", turn_id: "turn", git_tree_oid: "tree",
    annotations: [{ path: "old.ts", side: "old", start_line: 5, end_line: 6, body_md: "old side" }],
  });
});

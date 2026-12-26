import { expect, it } from "vitest";
import { giveBackUnsentDraft } from "../src/unsentDraft";

it("writes failed text directly into the target thread bucket when empty", () => {
  const next = giveBackUnsentDraft({ t1: "", t2: "other" }, "t1", "Message A");
  expect(next).toEqual({ t1: "Message A", t2: "other" });
});

it("prepends failed text before newly typed text with a blank line without losing either", () => {
  const next = giveBackUnsentDraft({ t1: "Message B still typing" }, "t1", "Message A");
  expect(next).toEqual({ t1: "Message A\n\nMessage B still typing" });
});

it("restores into an inactive thread bucket without disturbing the active thread draft", () => {
  const prev = { t1: "", t2: "Working in thread 2" };
  const next = giveBackUnsentDraft(prev, "t1", "Failed message from thread 1");
  expect(next).toEqual({
    t1: "Failed message from thread 1",
    t2: "Working in thread 2",
  });
});

it("ignores blank failed text and returns the original reference", () => {
  const prev = { t1: "Keep me" };
  expect(giveBackUnsentDraft(prev, "t1", "   ")).toBe(prev);
});

it("P1-4: preserves leading indentation, multiline indentation, trailing whitespace, and whitespace-only follow-up drafts", () => {
  const indented = "    if (ok) {\n      return true;\n    }  ";
  expect(giveBackUnsentDraft({ t1: "" }, "t1", indented)).toEqual({ t1: indented });
  expect(giveBackUnsentDraft({ t1: "   " }, "t1", indented)).toEqual({
    t1: `${indented}\n\n   `,
  });
  expect(giveBackUnsentDraft({ t1: "\n  " }, "t1", "  keep indent ")).toEqual({
    t1: "  keep indent \n\n\n  ",
  });
});

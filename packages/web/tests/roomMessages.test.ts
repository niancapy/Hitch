import { expect, it, vi } from "vitest";
import type { RoomMessage } from "@hitch/protocol";
import { requestId } from "../src/uuid";
import { mergeMessages, mentionAt } from "../src/roomMessages";

it("sorts late deliveries by local sequence and filters other rooms before deduplication", () => {
  const old: RoomMessage = { group_id: "r", seq: 1, message_id: "a", sender_kind: "human", sender_id: "owner",
    sender_name: "Owner", origin_node_id: "local", body_md: "one", created_at_ms: 900, message_kind: "message",
    root_id: null, root_node_id: null, reply_to_id: null, chain_depth: 0, mentions: [] };
  const newer = { ...old, seq: 5, message_id: "b", created_at_ms: 100, body_md: "two" };
  expect(mergeMessages("r", [newer], [old, { ...newer }, { ...old, group_id: "s", body_md: "other" }])).toEqual([old, newer]);
});

it("completes handles at the caret, including a Chinese prefix, without treating emails as mentions", () => {
  expect(mentionAt("给@dev-1 复核", 7)).toEqual({ start: 1, query: "dev-1" });
  expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
  expect(mentionAt("test@dev", 8)).toBeNull();
  expect(mentionAt("@@dev", 5)).toBeNull();
  expect(mentionAt("@dev ", 5)).toBeNull();
});

it("uses the 48-bit millisecond timestamp in a canonical v7 room message ID", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(0x0194abcdefff);
  try {
    expect(requestId(7)).toMatch(/^0194abcd-efff-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
  } finally {
    now.mockRestore();
  }
});

it.each([
  "```py\n@", "~~~\n@", "`@sc", "文字 ``a ` @sc", "文字 ````a ```\n@sc",
  "  ````py\n```\n@sc", "~~~\n```\n@sc", "```\n``` not a close\n@sc",
])("ignores mention candidates inside code at the caret in %j", prefix => {
  expect(mentionAt(prefix + " 后文", prefix.length)).toBeNull();
});

it.each([
  "```code``` ", "``a ` b`` ", "文字 ````a ```\nb```` ",
  "  ```py\n@inside\n````  \n", "~~~~text\n@inside\n~~~~\n",
])("resumes mention completion after closed code in %j", prefix => {
  expect(mentionAt(prefix + "@Sc", prefix.length + 3)).toEqual({ start: prefix.length, query: "sc" });
});

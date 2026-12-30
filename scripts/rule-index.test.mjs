import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./rule-index.mjs", import.meta.url));

test("routes nested filenames and architecture paths across Windows checkouts", (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "hitch-rules-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const run = (...args) => execFileSync(process.execPath, [script, ...args], {
    cwd, encoding: "utf8", stdio: "pipe",
  });
  const index = path.join(cwd, "docs/rules/INDEX.json");
  fs.mkdirSync(path.dirname(index), { recursive: true });
  fs.mkdirSync(path.join(cwd, "docs/architecture"));
  fs.writeFileSync(path.join(cwd, "docs/rules/tests.md"),
    '---\r\ntitle: "Tests"\r\npaths:\r\n  - "*.test.*"\r\n---\r\n');
  fs.writeFileSync(path.join(cwd, "docs/architecture/invariants.md"),
    '---\ntitle: Core\npaths: ["crates/**/*.rs"]\n---\n');

  run("write");
  const json = fs.readFileSync(index, "utf8");
  assert.deepEqual(JSON.parse(json), [
    { file: "docs/architecture/invariants.md", title: "Core", paths: ["crates/**/*.rs"] },
    { file: "docs/rules/tests.md", title: "Tests", paths: ["*.test.*"] },
  ]);
  fs.writeFileSync(index, json.replaceAll("\n", "\r\n"));
  run("check");
  assert.equal(run("for", ".\\web\\a.test.ts", "b.test.ts").trim(), "- docs/rules/tests.md (Tests)");
  assert.equal(run("for", "crates/main.rs").trim(), "- docs/architecture/invariants.md (Core)");
  assert.equal(run("for", "web/contest.ts").trim(), "No matching rules.");
  fs.writeFileSync(index, "[]\n");
  assert.throws(() => run("check"), { status: 1, stderr: /out of date/i });
});

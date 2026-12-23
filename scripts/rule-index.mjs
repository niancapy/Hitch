#!/usr/bin/env node
// Zero-dep rule router: node scripts/rule-index.mjs <write|check|for <paths...>>
import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SCAN_DIRS = ["docs/rules", "docs/architecture"];
const INDEX_PATH = path.join(ROOT, "docs/rules/rule-index.md");

function walkMd(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMd(full));
    else if (e.isFile() && e.name.endsWith(".md") && path.resolve(full) !== path.resolve(INDEX_PATH)) {
      out.push(full);
    }
  }
  return out;
}

function parseRule(absPath) {
  const relPath = path.relative(ROOT, absPath).split(path.sep).join("/");
  const lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/).slice(0, 25);
  let title = path.basename(absPath, ".md");
  let when = "";
  let pathsRaw = "";

  for (const line of lines) {
    if (line.startsWith("# ") && title === path.basename(absPath, ".md")) title = line.slice(2).trim();
    const w = line.match(/^>\s*\*\*读取时机\*\*[：:]\s*(.+)$/);
    if (w) when = w[1].trim();
    const p = line.match(/^>\s*\*\*适用路径\*\*[：:]\s*(.+)$/);
    if (p) pathsRaw = p[1].trim();
  }
  if (!when && !pathsRaw) return null;

  const patterns = [];
  for (const m of pathsRaw.matchAll(/`([^`]+)`/g)) {
    for (const part of m[1].split(",")) {
      const s = part.trim();
      if (s && !s.startsWith("<")) patterns.push(s);
    }
  }
  return { relPath, title, when, patterns };
}

function globToRe(glob) {
  const g = glob.trim().replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 2; }
        else { re += ".*"; i += 1; }
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if ("+.^$|()[]\\{}".includes(c)) re += "\\" + c;
    else re += c;
  }
  return new RegExp(re + "$");
}

function collect() {
  return SCAN_DIRS.flatMap((d) => walkMd(path.join(ROOT, d)))
    .map(parseRule)
    .filter(Boolean)
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function render(rules) {
  const rows = rules.map((r) => {
    const link = path.relative(path.dirname(INDEX_PATH), path.join(ROOT, r.relPath)).split(path.sep).join("/");
    const pats = r.patterns.length ? r.patterns.map((p) => "`" + p + "`").join("<br>") : "按主题";
    return `| [${r.title}](${link}) | ${r.when || "-"} | ${pats} |`;
  });
  return [
    "# 规则索引",
    "",
    "> 由 `node scripts/rule-index.mjs write` 生成，勿手改。改动前运行 `node scripts/rule-index.mjs for <路径…>`。",
    "",
    "| 规则 | 读取时机 | 适用路径 |",
    "| --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

const [, , cmd, ...args] = process.argv;
const rules = collect();

if (cmd === "write") {
  fs.mkdirSync(path.dirname(INDEX_PATH), { recursive: true });
  fs.writeFileSync(INDEX_PATH, render(rules), "utf8");
  console.log(`Updated docs/rules/rule-index.md (${rules.length} rules).`);
} else if (cmd === "check") {
  const cur = fs.existsSync(INDEX_PATH) ? fs.readFileSync(INDEX_PATH, "utf8").replace(/\r\n/g, "\n") : "";
  if (cur !== render(rules)) {
    console.error("docs/rules/rule-index.md out of date. Run: node scripts/rule-index.mjs write");
    process.exit(1);
  }
  console.log(`OK (${rules.length} rules).`);
} else if (cmd === "for" && args.length) {
  const norm = args.map((p) => p.replace(/^\.\//, "").split(path.sep).join("/"));
  const hit = rules.filter((r) => r.patterns.some((pat) => norm.some((fp) => globToRe(pat).test(fp))));
  const topic = rules.filter((r) => r.patterns.length === 0);
  for (const r of hit) console.log(`- ${r.relPath} (${r.when})`);
  if (!hit.length) console.log("No path-scoped rules matched.");
  if (topic.length) {
    console.log("Topic rules:");
    for (const r of topic) console.log(`- ${r.relPath} (${r.when})`);
  }
} else {
  console.error("Usage: node scripts/rule-index.mjs <write|check|for <paths...>>");
  process.exit(2);
}

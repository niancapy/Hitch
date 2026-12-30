#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const DEFAULT_RULES_DIR = "docs/rules";

function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/);
  if (!lines.length || lines[0].trim() !== "---") return {};
  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return {};

  const meta = { paths: [] };
  let inPaths = false;
  for (const raw of lines.slice(1, endIdx)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:(.*)$/);
    if (kv) {
      const key = kv[1].trim();
      const val = kv[2].trim().replace(/^["']|["']$/g, "");
      if (key === "paths") {
        inPaths = true;
        if (val.startsWith("[") && val.endsWith("]")) {
          const items = val
            .slice(1, -1)
            .split(",")
            .map((s) => s.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean);
          meta.paths.push(...items);
          inPaths = false;
        }
      } else {
        inPaths = false;
        meta[key] = val;
      }
    } else if (inPaths && line.trimStart().startsWith("- ")) {
      const item = line.trimStart().slice(2).trim().replace(/^["']|["']$/g, "");
      if (item) meta.paths.push(item);
    }
  }
  return meta;
}

function globToRe(g) {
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

function matchPath(target, pattern) {
  const normTarget = target.replace(/\\/g, "/").replace(/^\.\//, "");
  const normPat = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  return globToRe(normPat).test(normPat.includes("/") ? normTarget : path.posix.basename(normTarget));
}

function walkMarkdown(dir) {
  if (!fs.existsSync(dir)) return [];
  const res = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) res.push(...walkMarkdown(full));
    else if (entry.isFile() && entry.name.endsWith(".md")) res.push(full);
  }
  return res;
}

function buildIndex(dirs, root) {
  const entries = [];
  for (const file of dirs.flatMap(walkMarkdown).sort()) {
    const rel = path.relative(root, file).replace(/\\/g, "/");
    const meta = parseFrontmatter(fs.readFileSync(file, "utf8"));
    if (!meta.paths || !meta.paths.length) continue;
    entries.push({
      file: rel,
      title: meta.title || path.basename(file, ".md"),
      paths: meta.paths,
    });
  }
  return entries;
}

function main() {
  const root = process.cwd();
  let args = process.argv.slice(2);
  let dirs = [DEFAULT_RULES_DIR, "docs/architecture"];
  if (args[0] === "--rules-dir" && args[1]) {
    dirs = [args[1]];
    args = args.slice(2);
  }
  const indexFile = path.join(dirs[0], "INDEX.json");
  const cmd = args[0];

  if (!cmd) {
    console.error("Usage: rule-index.mjs [--rules-dir DIR] <write|check|for> [paths...]");
    process.exit(2);
  }

  if (cmd === "write") {
    const entries = buildIndex(dirs, root);
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(indexFile, JSON.stringify(entries, null, 2) + "\n", "utf8");
    console.log(`Wrote ${entries.length} rule entries to ${indexFile}`);
    return;
  }

  if (cmd === "check") {
    const expected = JSON.stringify(buildIndex(dirs, root), null, 2) + "\n";
    if (!fs.existsSync(indexFile)) {
      console.error(`Missing index file: ${indexFile}`);
      process.exit(1);
    }
    const actual = fs.readFileSync(indexFile, "utf8").replace(/\r\n/g, "\n");
    if (actual !== expected) {
      console.error(`Index out of date: ${indexFile}. Run \`rule-index.mjs write\`.`);
      process.exit(1);
    }
    console.log(`OK: ${indexFile} is up to date.`);
    return;
  }

  if (cmd === "for") {
    const targets = args.slice(1);
    if (!targets.length) {
      console.error("Usage: rule-index.mjs for <path> [<path> ...]");
      process.exit(2);
    }
    const entries = fs.existsSync(indexFile)
      ? JSON.parse(fs.readFileSync(indexFile, "utf8"))
      : buildIndex(dirs, root);
    const matched = entries.filter((entry) =>
      targets.some((target) => entry.paths.some((pattern) => matchPath(target, pattern))),
    );
    if (!matched.length) {
      console.log("No matching rules.");
      return;
    }
    for (const item of matched) {
      console.log(`- ${item.file} (${item.title})`);
    }
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  process.exit(2);
}

main();

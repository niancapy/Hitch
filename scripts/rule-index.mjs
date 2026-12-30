#!/usr/bin/env node
/**
 * Zero-dependency Node.js path & filename-suffix rule router (write / check / for).
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_RULES_DIR = "docs/rules";

function stripQuotes(val) {
  const s = val.trim();
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) {
    return s.slice(1, -1);
  }
  return s;
}

function normalizePath(p) {
  return p.replace(/\\/g, "/").replace(/^\.\//, "");
}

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
      const val = stripQuotes(kv[2]);
      if (key === "paths" || key === "applies_to") {
        inPaths = true;
        if (val.startsWith("[") && val.endsWith("]")) {
          const items = val
            .slice(1, -1)
            .split(",")
            .map((s) => stripQuotes(s))
            .filter(Boolean);
          meta.paths.push(...items);
          inPaths = false;
        }
      } else {
        inPaths = false;
        if (key === "title") meta.title = val;
      }
    } else if (inPaths && line.trimStart().startsWith("- ")) {
      const item = stripQuotes(line.trimStart().slice(2));
      if (item) meta.paths.push(item);
    }
  }
  meta.paths = [...new Set(meta.paths)];
  return meta;
}

function globToRegex(pat) {
  let out = "^";
  for (let i = 0; i < pat.length; ) {
    const c = pat[i];
    if (c === "*") {
      if (pat[i + 1] === "*") {
        if (pat[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  out += "$";
  return new RegExp(out, "u");
}

function matchPath(target, pattern) {
  const normTarget = normalizePath(target);
  const normPat = normalizePath(pattern);
  const re = globToRegex(normPat);
  if (!normPat.includes("/") && re.test(normTarget.split("/").pop())) {
    return true;
  }
  return re.test(normTarget);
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

function buildIndex(rulesDir, root) {
  const entries = [];
  const sources = [rulesDir];
  if (path.resolve(rulesDir) === path.resolve(DEFAULT_RULES_DIR)) {
    sources.push("docs/architecture/subsystems");
  }
  for (const dir of sources) {
    for (const file of walkMarkdown(dir)) {
      const rel = path.relative(root, file).replace(/\\/g, "/");
      const meta = parseFrontmatter(fs.readFileSync(file, "utf8"));
      if (!meta.paths || !meta.paths.length) continue;
      entries.push({
        file: rel,
        title: meta.title || path.basename(file, ".md"),
        paths: meta.paths,
      });
    }
  }
  return entries.sort((a, b) => Buffer.compare(Buffer.from(a.file), Buffer.from(b.file)));
}

function main() {
  const root = process.cwd();
  let args = process.argv.slice(2);
  let rulesDir = DEFAULT_RULES_DIR;
  if (args[0] === "--rules-dir" && args[1]) {
    rulesDir = args[1];
    args = args.slice(2);
  }
  const indexFile = path.join(rulesDir, "INDEX.json");
  const cmd = args[0];

  if (!cmd) {
    console.error("Usage: rule-index.mjs [--rules-dir DIR] <write|check|for> [paths...]");
    process.exit(2);
  }

  if (cmd === "write") {
    const entries = buildIndex(rulesDir, root);
    fs.mkdirSync(path.dirname(indexFile), { recursive: true });
    fs.writeFileSync(indexFile, JSON.stringify(entries, null, 2) + "\n", "utf8");
    console.log(`Wrote ${entries.length} rule entries to ${indexFile}`);
    return;
  }

  if (cmd === "check") {
    const expected = JSON.stringify(buildIndex(rulesDir, root), null, 2) + "\n";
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
    let targets = args.slice(1);
    if (!targets.length || (targets.includes("--diff") &&
        (targets[0] !== "--diff" || targets.length > 2 || targets[1]?.startsWith("-")))) {
      console.error("Usage: rule-index.mjs for <path> ... | for --diff [base-ref]");
      process.exit(2);
    }
    if (targets[0] === "--diff") {
      const diff = ["diff", "-z", "--name-only", "--diff-filter=ACMRTUXB"];
      const hasBase = targets.length === 2;
      const commands = hasBase
        ? [[...diff, targets[1] + "...HEAD", "--"]]
        : [[...diff, "--cached"], diff, ["ls-files", "-z", "--others", "--exclude-standard"]];
      try {
        const files = commands.flatMap(command =>
          execFileSync("git", command, { encoding: "utf8", maxBuffer: Infinity }).split("\0"));
        targets = [...new Set(files.filter(Boolean))];
        if (!hasBase) {
          targets = targets.filter((f) => fs.existsSync(path.join(root, f)));
        }
      } catch (error) {
        console.error(error.message);
        process.exit(1);
      }
      if (!targets.length) return;
    }
    const entries = fs.existsSync(indexFile)
      ? JSON.parse(fs.readFileSync(indexFile, "utf8"))
      : buildIndex(rulesDir, root);
    const matched = entries.filter((entry) =>
      targets.some((t) => entry.paths.some((p) => matchPath(t, p)))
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

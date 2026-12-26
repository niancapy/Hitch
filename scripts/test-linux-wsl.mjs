#!/usr/bin/env node
// Zero-dependency Linux WSL2 Rust gate runner (clippy + cargo test --no-fail-fast).
// Usage: node scripts/test-linux-wsl.mjs [--distro <name>] [--clippy-only] [--test-only] [--package <crate>] [--test <name>] [--sync] [--threads <n>] [-- <extra cargo test args>]

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");

const USAGE = `Usage: node scripts/test-linux-wsl.mjs [options] [-- <extra cargo test args>]

Run Hitch's Rust Linux Clippy and test gate inside WSL2 using an isolated
Linux ext4 target directory ($HOME/.cache/hitch-wsl-target by default).

Options:
  --distro <name>        WSL distribution name (default: auto-detect Rocky/Ubuntu)
  --clippy-only          Run cargo clippy (-D warnings) only, skip cargo test
  --test-only            Run cargo test (--no-fail-fast) only, skip cargo clippy
  -p, --package <crate>  Scope clippy/test to specific workspace crate (repeatable)
  --test <name>          Run specific integration test target via cargo test --test (repeatable)
  --sync                 Sync workspace to $HOME/.cache/hitch-wsl-src/<hash> via rsync
                         (--checksum, --delete --delete-excluded; excludes target/,
                         node_modules/, dist/, .git) instead of direct /mnt/
  --threads <n>          Set RUST_TEST_THREADS for cargo test (default: 2)
  -h, --help             Show this help message
`;

export function parseArgs(argv) {
  const opts = {
    distro: null,
    clippyOnly: false,
    testOnly: false,
    packages: [],
    tests: [],
    sync: false,
    threads: "2",
    extraTestArgs: [],
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      opts.extraTestArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--clippy-only") {
      opts.clippyOnly = true;
    } else if (arg === "--test-only") {
      opts.testOnly = true;
    } else if (arg === "--sync") {
      opts.sync = true;
    } else if (arg === "--distro") {
      const val = argv[++i];
      if (!val) throw new Error("--distro requires a distribution name");
      opts.distro = val;
    } else if (arg.startsWith("--distro=")) {
      const val = arg.slice("--distro=".length);
      if (!val) throw new Error("--distro requires a distribution name");
      opts.distro = val;
    } else if (arg === "-p" || arg === "--package") {
      const val = argv[++i];
      if (!val) throw new Error(`${arg} requires a crate name`);
      opts.packages.push(val);
    } else if (arg.startsWith("--package=")) {
      const val = arg.slice("--package=".length);
      if (!val) throw new Error("--package requires a crate name");
      opts.packages.push(val);
    } else if (arg === "--test") {
      const val = argv[++i];
      if (!val) throw new Error("--test requires a test target name");
      opts.tests.push(val);
    } else if (arg.startsWith("--test=")) {
      const val = arg.slice("--test=".length);
      if (!val) throw new Error("--test requires a test target name");
      opts.tests.push(val);
    } else if (arg === "--threads") {
      const val = argv[++i];
      if (!val || !/^[1-9]\d*$/.test(val)) {
        throw new Error("--threads requires a positive integer");
      }
      opts.threads = val;
    } else if (arg.startsWith("--threads=")) {
      const val = arg.slice("--threads=".length);
      if (!val || !/^[1-9]\d*$/.test(val)) {
        throw new Error("--threads requires a positive integer");
      }
      opts.threads = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.clippyOnly && opts.testOnly) {
    throw new Error("--clippy-only and --test-only cannot be used together");
  }

  return opts;
}

class WslProbeError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = "WslProbeError";
    this.exitCode = exitCode;
  }
}

export function decodeWslListOutput(buf) {
  if (!buf || buf.length === 0) return [];
  let text;
  if (typeof buf === "string") {
    text = buf;
  } else {
    const hasUtf16LeBom = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
    const isUtf16Le = hasUtf16LeBom || buf.includes(0);
    text = isUtf16Le ? buf.toString("utf16le") : buf.toString("utf8");
  }
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => line.replace(/\0/g, "").trim())
    .filter(Boolean);
}

export function parseWslVerboseList(buf) {
  const lines = decodeWslListOutput(buf);
  const entries = [];
  for (const rawLine of lines) {
    const isDefault = /^\*/.test(rawLine);
    const cleaned = rawLine.replace(/^\*\s*/, "").trim();
    if (!cleaned) continue;

    let name;
    let state;
    let versionStr;

    const cols = cleaned.split(/\s{2,}/);
    if (cols.length >= 3 && /^\d+$/.test(cols[cols.length - 1])) {
      versionStr = cols[cols.length - 1];
      state = cols[cols.length - 2];
      name = cols.slice(0, -2).join(" ").trim();
    } else {
      const match = cleaned.match(/^(.+?)\s+(\S+)\s+(\d+)$/);
      if (!match) continue;
      [, name, state, versionStr] = match;
    }

    const version = Number.parseInt(versionStr, 10);
    if (!name || !Number.isInteger(version)) continue;
    entries.push({ name, state, version, isDefault });
  }
  return entries;
}

export function pickDefaultDistro(distros) {
  const usable = distros.filter((d) => {
    const name = typeof d === "string" ? d : d.name;
    const isWsl2 = typeof d === "string" ? true : d.version === 2;
    return isWsl2 && !/^docker-desktop/i.test(name);
  });
  if (usable.length === 0) return null;
  const nameOf = (d) => (typeof d === "string" ? d : d.name);
  const rocky = usable.find((d) => /rocky/i.test(nameOf(d)));
  if (rocky) return nameOf(rocky);
  const ubuntu = usable.find((d) => /ubuntu/i.test(nameOf(d)));
  if (ubuntu) return nameOf(ubuntu);
  return nameOf(usable[0]);
}

export function listWslDistros(spawnFn = spawnSync) {
  const res = spawnFn("wsl.exe", ["-l", "-v"], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) {
    throw new WslProbeError(`Failed to invoke wsl.exe: ${res.error.message}`, 1);
  }
  if (res.signal) {
    throw new WslProbeError(`wsl.exe -l -v terminated by signal ${res.signal}`, 1);
  }
  if (res.status !== 0) {
    const stderr = decodeWslListOutput(res.stderr).join("\n");
    const stdout = decodeWslListOutput(res.stdout).join("\n");
    const detail = stderr || stdout || "unknown error";
    const exitCode = Number.isInteger(res.status) && res.status !== 0 ? res.status : 1;
    throw new WslProbeError(`wsl.exe -l -v failed (exit ${exitCode}): ${detail}`, exitCode);
  }
  return parseWslVerboseList(res.stdout);
}

export function resolveWslDistro({
  requestedDistro = null,
  uncDistro = null,
  spawnSync: spawnFn = spawnSync,
} = {}) {
  if (uncDistro && requestedDistro && requestedDistro.toLowerCase() !== uncDistro.toLowerCase()) {
    throw new WslProbeError(
      `UNC workspace path belongs to WSL distribution "${uncDistro}", which conflicts with --distro "${requestedDistro}". Omit --distro or pass --distro ${uncDistro}.`,
      2
    );
  }

  const targetDistro = requestedDistro ?? uncDistro;
  const distros = listWslDistros(spawnFn);

  if (targetDistro) {
    const matched = distros.find((d) => d.name.toLowerCase() === targetDistro.toLowerCase());
    if (!matched) {
      const available =
        distros.length > 0
          ? distros.map((d) => `${d.name} (WSL${d.version})`).join(", ")
          : "none";
      throw new WslProbeError(
        `WSL distribution "${targetDistro}" was not found via "wsl -l -v" (available: ${available}).`,
        2
      );
    }
    if (matched.version !== 2) {
      throw new WslProbeError(
        `WSL distribution "${matched.name}" is WSL${matched.version}; WSL2 is required. Upgrade it with "wsl --set-version ${matched.name} 2".`,
        2
      );
    }
    return matched.name;
  }

  const chosen = pickDefaultDistro(distros);
  if (!chosen) {
    const wsl1 = distros.filter(
      (d) => d.version === 1 && !/^docker-desktop/i.test(d.name)
    );
    if (wsl1.length > 0) {
      const names = wsl1.map((d) => d.name).join(", ");
      throw new WslProbeError(
        `Only WSL1 distribution(s) found (${names}); WSL2 is required. Upgrade with "wsl --set-version ${wsl1[0].name} 2" or install a WSL2 distribution.`,
        2
      );
    }
    throw new WslProbeError(
      "No usable WSL2 Linux distribution found. Install Rocky Linux or Ubuntu in WSL2 or pass --distro <name>.",
      2
    );
  }
  return chosen;
}

export function detectWslDistro(spawnFn = spawnSync) {
  return resolveWslDistro({ spawnSync: spawnFn });
}

export function parseWslPath(winPath) {
  const normalized = winPath.trim();
  const driveMatch = normalized.match(/^([A-Za-z]):[\\/](.*)$/);
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase();
    const rest = driveMatch[2].replace(/\\/g, "/").replace(/\/+$/, "");
    return {
      wslPath: rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`,
      uncDistro: null,
    };
  }
  const driveOnly = normalized.match(/^([A-Za-z]):$/);
  if (driveOnly) {
    return {
      wslPath: `/mnt/${driveOnly[1].toLowerCase()}`,
      uncDistro: null,
    };
  }
  if (/^(?:\\\\|\/\/)wsl(?:\$|\.localhost)(?:[\\/]|$)/i.test(normalized)) {
    const wslUnc = normalized.match(
      /^(?:\\\\|\/\/)wsl(?:\$|\.localhost)[\\/]([^\\/]+)(?:[\\/](.*))?$/i
    );
    if (!wslUnc) {
      throw new Error(`Cannot convert WSL UNC path (missing distribution name): ${winPath}`);
    }
    const uncDistro = wslUnc[1];
    const rest = (wslUnc[2] ?? "").replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    return {
      wslPath: rest ? `/${rest}` : "/",
      uncDistro,
    };
  }
  if (normalized.startsWith("/")) {
    return {
      wslPath: normalized,
      uncDistro: null,
    };
  }
  throw new Error(`Cannot convert path to WSL format: ${winPath}`);
}

export function toWslPath(winPath) {
  return parseWslPath(winPath).wslPath;
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function buildBashScript({ winRoot, wslRoot, opts }) {
  const scopeArgs =
    opts.packages.length > 0
      ? opts.packages.flatMap((pkg) => ["-p", pkg])
      : ["--workspace"];

  const clippyCmd = [
    "cargo",
    "clippy",
    ...scopeArgs,
    "--locked",
    "--",
    "-D",
    "warnings",
  ]
    .map(shellQuote)
    .join(" ");

  const testCmdParts = [
    "cargo",
    "test",
    ...scopeArgs,
    ...opts.tests.flatMap((t) => ["--test", t]),
    "--locked",
    "--no-fail-fast",
  ];
  if (opts.extraTestArgs.length > 0) {
    testCmdParts.push("--", ...opts.extraTestArgs);
  }
  const testCmd = testCmdParts.map(shellQuote).join(" ");

  const repoHash = createHash("sha256").update(winRoot).digest("hex").slice(0, 12);

  const lines = [
    "set -euo pipefail",
    'export PATH="$HOME/.cargo/bin:/usr/local/bin:$PATH"',
    'export CARGO_TARGET_DIR="${HITCH_WSL_TARGET_DIR:-$HOME/.cache/hitch-wsl-target}"',
    'export CARGO_TERM_COLOR="${CARGO_TERM_COLOR:-always}"',
    'mkdir -p "$CARGO_TARGET_DIR"',
    "",
    'if ! command -v cargo >/dev/null 2>&1 || ! command -v rustc >/dev/null 2>&1; then',
    '  echo "[test-linux-wsl] ERROR: cargo/rustc not found in WSL PATH ($PATH)." >&2',
    '  echo "[test-linux-wsl] Install stable Rust via https://sh.rustup.rs with clippy component." >&2',
    "  exit 127",
    "fi",
    "",
    `SRC_DIR=${shellQuote(wslRoot)}`,
    'if [ ! -d "$SRC_DIR" ] && command -v wslpath >/dev/null 2>&1; then',
    `  SRC_DIR="$(wslpath -a -u -- ${shellQuote(winRoot)})"`,
    "fi",
    'if [ ! -f "$SRC_DIR/Cargo.toml" ]; then',
    '  echo "[test-linux-wsl] ERROR: Cargo.toml not found at $SRC_DIR" >&2',
    "  exit 2",
    "fi",
    "",
  ];

  if (opts.sync) {
    lines.push(
      `WORK_DIR="$HOME/.cache/hitch-wsl-src/${repoHash}"`,
      'mkdir -p "$WORK_DIR"',
      'if ! command -v rsync >/dev/null 2>&1; then',
      '  echo "[test-linux-wsl] ERROR: --sync requires rsync inside WSL." >&2',
      "  exit 127",
      "fi",
      'echo "[test-linux-wsl] Syncing workspace to $WORK_DIR ..."',
      'rsync -a --checksum --delete --delete-excluded --exclude \'target/\' --exclude \'node_modules/\' --exclude \'dist/\' --exclude \'.git\' "$SRC_DIR/" "$WORK_DIR/"',
      'cd "$WORK_DIR"'
    );
  } else {
    lines.push('cd "$SRC_DIR"');
  }

  lines.push(
    "",
    'echo "[test-linux-wsl] Workdir : $(pwd)"',
    'echo "[test-linux-wsl] Target  : $CARGO_TARGET_DIR"',
    'echo "[test-linux-wsl] Rustc   : $(rustc --version)"',
    'echo "[test-linux-wsl] Clippy  : $(cargo clippy --version)"',
    "",
    "if ! cargo metadata --offline --locked --format-version 1 >/dev/null 2>&1; then",
    '  echo "[test-linux-wsl] Fetching missing locked crates into WSL cargo cache ..."',
    "  cargo fetch --locked",
    "fi",
    "",
    "# Clear proxy variables before running clippy/tests so loopback HTTP/WS tests stay local.",
    "unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY all_proxy ALL_PROXY",
    ""
  );

  if (!opts.testOnly) {
    lines.push(
      `echo ${shellQuote(`[test-linux-wsl] Running: ${clippyCmd}`)}`,
      clippyCmd,
      ""
    );
  }

  if (!opts.clippyOnly) {
    lines.push(
      `echo ${shellQuote(`[test-linux-wsl] Running: RUST_TEST_THREADS=${opts.threads} ${testCmd}`)}`,
      `RUST_TEST_THREADS=${shellQuote(opts.threads)} ${testCmd}`,
      ""
    );
  }

  return `${lines.join("\n")}\n`;
}

export function main(argv = process.argv.slice(2), rootDir = DEFAULT_ROOT, deps = {}) {
  const spawnFn = deps.spawnSync ?? spawnSync;
  const existsFn = deps.existsSync ?? fs.existsSync;
  const platform = deps.platform ?? process.platform;

  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    console.error(`[test-linux-wsl] ${err.message}`);
    console.error("Run with --help for usage.");
    return 2;
  }

  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  if (!existsFn(path.join(rootDir, "Cargo.toml"))) {
    console.error(`[test-linux-wsl] Cargo.toml not found in ${rootDir}`);
    return 2;
  }

  if (platform === "linux") {
    const bashScript = buildBashScript({ winRoot: rootDir, wslRoot: rootDir, opts });
    const res = spawnFn("bash", ["-s"], {
      input: bashScript,
      stdio: ["pipe", "inherit", "inherit"],
    });
    if (res.error) {
      console.error(`[test-linux-wsl] Failed to invoke bash: ${res.error.message}`);
      return 1;
    }
    if (res.signal) {
      console.error(`[test-linux-wsl] bash process terminated by signal ${res.signal}`);
      return 1;
    }
    return res.status ?? 1;
  }

  if (platform !== "win32") {
    console.error(
      `[test-linux-wsl] Unsupported host platform "${platform}". Run on Windows (WSL2) or Linux.`
    );
    return 2;
  }

  let wslRoot;
  let distro;
  try {
    const parsedPath = parseWslPath(rootDir);
    wslRoot = parsedPath.wslPath;
    distro = resolveWslDistro({
      requestedDistro: opts.distro,
      uncDistro: parsedPath.uncDistro,
      spawnSync: spawnFn,
    });
  } catch (err) {
    console.error(`[test-linux-wsl] ${err.message}`);
    return Number.isInteger(err.exitCode) && err.exitCode !== 0 ? err.exitCode : 2;
  }

  console.log(`[test-linux-wsl] Distro  : ${distro}`);
  const bashScript = buildBashScript({ winRoot: rootDir, wslRoot, opts });

  const res = spawnFn("wsl.exe", ["-d", distro, "--", "bash", "-s"], {
    input: bashScript,
    windowsHide: true,
    stdio: ["pipe", "inherit", "inherit"],
  });

  if (res.error) {
    console.error(`[test-linux-wsl] Failed to invoke wsl.exe: ${res.error.message}`);
    return 1;
  }
  if (res.signal) {
    console.error(`[test-linux-wsl] WSL process terminated by signal ${res.signal}`);
    return 1;
  }
  return res.status ?? 1;
}

const isMain =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  process.exitCode = main();
}

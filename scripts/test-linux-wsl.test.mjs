import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import * as wslGate from "./test-linux-wsl.mjs";

function utf16leBuffer(text, { bom = false } = {}) {
  const body = Buffer.from(text, "utf16le");
  return bom ? Buffer.concat([Buffer.from([0xff, 0xfe]), body]) : body;
}

function captureConsole(fn) {
  const origError = console.error;
  const origLog = console.log;
  const errors = [];
  const logs = [];
  console.error = (...args) => errors.push(args.join(" "));
  console.log = (...args) => logs.push(args.join(" "));
  try {
    const result = fn();
    return { result, errors: errors.join("\n"), logs: logs.join("\n") };
  } finally {
    console.error = origError;
    console.log = origLog;
  }
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hitch-wsl-sync-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("P1-1: --sync rsync exclusions, cleanup, and same-second same-length checksum sync", () => {
  it("emits unanchored directory excludes, .git file/dir exclude, --delete-excluded, and --checksum", () => {
    const script = wslGate.buildBashScript({
      winRoot: "E:\\WorkSpace\\Hitch",
      wslRoot: "/mnt/e/WorkSpace/Hitch",
      opts: wslGate.parseArgs(["--sync", "--clippy-only"]),
    });

    const rsyncLine = script
      .split("\n")
      .find((line) => line.trimStart().startsWith("rsync "));
    assert.ok(rsyncLine, "expected an rsync invocation in --sync bash script");

    assert.match(rsyncLine, /(?:^|\s)(?:--checksum|-c)(?:\s|$)/, "rsync must enable --checksum (-c)");
    assert.match(rsyncLine, /(?:^|\s)--delete(?:\s|$)/, "rsync must enable --delete");
    assert.match(rsyncLine, /(?:^|\s)--delete-excluded(?:\s|$)/, "rsync must enable --delete-excluded");

    assert.ok(
      rsyncLine.includes("--exclude 'target/'") || rsyncLine.includes("--exclude=target/"),
      `rsync must exclude target/ at all depths: ${rsyncLine}`
    );
    assert.ok(
      rsyncLine.includes("--exclude 'node_modules/'") || rsyncLine.includes("--exclude=node_modules/"),
      `rsync must exclude node_modules/ at all depths: ${rsyncLine}`
    );
    assert.ok(
      rsyncLine.includes("--exclude 'dist/'") || rsyncLine.includes("--exclude=dist/"),
      `rsync must exclude dist/ at all depths: ${rsyncLine}`
    );
    assert.ok(
      rsyncLine.includes("--exclude '.git'") || rsyncLine.includes("--exclude=.git "),
      `rsync must exclude .git files and directories at all depths: ${rsyncLine}`
    );

    assert.doesNotMatch(
      rsyncLine,
      /--exclude[=\s]+'?\/(?:target|node_modules|dist|\.git)/,
      `rsync excludes must not be root-anchored: ${rsyncLine}`
    );
  });

  it("real WSL2 --sync excludes nested artifacts/worktree .git, purges old excluded copies, and syncs same-second same-length rewrites", (t) => {
    if (process.platform !== "win32") {
      t.skip("Windows WSL2 host required for live --sync test");
      return;
    }

    const probe = spawnSync("wsl.exe", ["-l", "-v"], {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (probe.error || probe.status !== 0) {
      t.skip("WSL2 is unavailable on this host");
      return;
    }

    const rawText = (probe.stdout.includes(0) ? probe.stdout.toString("utf16le") : probe.stdout.toString("utf8"))
      .replace(/^\uFEFF/, "")
      .replace(/\0/g, "");
    const wsl2Distro = rawText
      .split(/\r?\n/)
      .map((l) => l.replace(/^\s*\*?\s*/, "").trim())
      .map((l) => l.match(/^(.+?)\s+(\S+)\s+(\d+)$/))
      .filter((m) => m && m[3] === "2" && !/^docker-desktop/i.test(m[1]))
      .map((m) => m[1])[0];

    if (!wsl2Distro) {
      t.skip("No WSL2 distro available on this host");
      return;
    }

    withTempDir((srcDir) => {
      // Populate workspace fixture with nested target/, node_modules/, dist/, and a worktree .git file.
      fs.mkdirSync(path.join(srcDir, "src"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "target"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "packages/desktop/src-tauri/target"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "node_modules/pkg"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "packages/web/node_modules/pkg"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "dist"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "packages/web/dist"), { recursive: true });
      fs.mkdirSync(path.join(srcDir, "nested/.git"), { recursive: true });

      const sampleFile = path.join(srcDir, "src/lib.rs");
      fs.writeFileSync(path.join(srcDir, "Cargo.toml"), "[workspace]\nmembers = []\n", "utf8");
      fs.writeFileSync(sampleFile, "one", "utf8");
      fs.writeFileSync(path.join(srcDir, "target/root.bin"), "skip", "utf8");
      fs.writeFileSync(path.join(srcDir, "packages/desktop/src-tauri/target/nested.bin"), "skip", "utf8");
      fs.writeFileSync(path.join(srcDir, "node_modules/pkg/index.js"), "skip", "utf8");
      fs.writeFileSync(path.join(srcDir, "packages/web/node_modules/pkg/index.js"), "skip", "utf8");
      fs.writeFileSync(path.join(srcDir, "dist/root.js"), "skip", "utf8");
      fs.writeFileSync(path.join(srcDir, "packages/web/dist/index.html"), "skip", "utf8");
      // Git worktrees have a regular `.git` file, not a directory.
      fs.writeFileSync(path.join(srcDir, ".git"), "gitdir: /fake/worktree/gitdir\n", "utf8");
      fs.writeFileSync(path.join(srcDir, "nested/.git/config"), "[core]\n", "utf8");

      const wslSrc = wslGate.toWslPath(srcDir);
      const generatedScript = wslGate.buildBashScript({
        winRoot: srcDir,
        wslRoot: wslSrc,
        opts: wslGate.parseArgs(["--sync", "--clippy-only"]),
      });
      const rsyncLine = generatedScript
        .split("\n")
        .find((line) => line.trimStart().startsWith("rsync "));
      assert.ok(rsyncLine, "expected rsync command in generated script");

      const workDir = `/tmp/hitch-wsl-sync-test-${process.pid}-${Date.now()}`;
      const runInWsl = (bashBody) => {
        const res = spawnSync("wsl.exe", ["-d", wsl2Distro, "--", "bash", "-s"], {
          input: `set -euo pipefail\n${bashBody}\n`,
          windowsHide: true,
          encoding: "utf8",
        });
        assert.equal(
          res.status,
          0,
          `WSL bash failed (status ${res.status}):\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
        );
        return res.stdout;
      };

      try {
        // Seed stale excluded files in destination to verify --delete-excluded cleans them up.
        runInWsl(`
          mkdir -p ${wslGate.shellQuote(workDir)}/target
          mkdir -p ${wslGate.shellQuote(workDir)}/packages/web/node_modules/old
          mkdir -p ${wslGate.shellQuote(workDir)}/packages/web/dist
          printf 'old' > ${wslGate.shellQuote(workDir)}/target/stale.txt
          printf 'old' > ${wslGate.shellQuote(workDir)}/packages/web/node_modules/old/a.js
          printf 'old' > ${wslGate.shellQuote(workDir)}/packages/web/dist/old.html
          printf 'gitdir: old' > ${wslGate.shellQuote(workDir)}/.git
          SRC_DIR=${wslGate.shellQuote(wslSrc)}
          WORK_DIR=${wslGate.shellQuote(workDir)}
          ${rsyncLine}
        `);

        const firstCheck = runInWsl(`
          cd ${wslGate.shellQuote(workDir)}
          cat src/lib.rs
          printf '\n'
          for p in target packages/desktop/src-tauri/target node_modules packages/web/node_modules dist packages/web/dist .git nested/.git; do
            if [ -e "$p" ]; then
              echo "LEAKED:$p"
            fi
          done
        `);
        const firstLines = firstCheck.trim().split(/\r?\n/);
        assert.equal(firstLines[0], "one");
        const leaked = firstLines.filter((l) => l.startsWith("LEAKED:"));
        assert.deepEqual(leaked, [], `Excluded paths must not exist in synced copy: ${leaked.join(", ")}`);

        // Overwrite `one` -> `two` with exact same byte length and identical mtime (same-second rewrite).
        const statBefore = fs.statSync(sampleFile);
        fs.writeFileSync(sampleFile, "two", "utf8");
        fs.utimesSync(sampleFile, statBefore.atime, statBefore.mtime);

        const secondContent = runInWsl(`
          SRC_DIR=${wslGate.shellQuote(wslSrc)}
          WORK_DIR=${wslGate.shellQuote(workDir)}
          ${rsyncLine}
          cat "$WORK_DIR/src/lib.rs"
        `);
        assert.equal(
          secondContent,
          "two",
          "same-second same-length rewrite ('one' -> 'two') must be synced via --checksum"
        );
      } finally {
        spawnSync("wsl.exe", ["-d", wsl2Distro, "--", "rm", "-rf", workDir], {
          windowsHide: true,
          stdio: "ignore",
        });
      }
    });
  });
});

describe("P1-2: WSL UNC path distro preservation and mismatch validation", () => {
  it("parses \\\\wsl.localhost\\<distro>\\... and \\\\wsl$\\<distro>\\... preserving the distro name", () => {
    assert.equal(typeof wslGate.parseWslPath, "function", "parseWslPath should be exported");

    assert.deepEqual(
      wslGate.parseWslPath("\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\Hitch"),
      { wslPath: "/home/dev/Hitch", uncDistro: "Ubuntu-24.04" }
    );
    assert.deepEqual(
      wslGate.parseWslPath("\\\\wsl$\\RockyLinux-10\\srv\\hitch\\"),
      { wslPath: "/srv/hitch", uncDistro: "RockyLinux-10" }
    );
    assert.deepEqual(
      wslGate.parseWslPath("\\\\wsl.localhost\\Debian"),
      { wslPath: "/", uncDistro: "Debian" }
    );
    assert.deepEqual(
      wslGate.parseWslPath("E:\\WorkSpace\\Hitch"),
      { wslPath: "/mnt/e/WorkSpace/Hitch", uncDistro: null }
    );
  });

  it("auto-binds to the UNC distro when --distro is omitted instead of auto-selecting another distro", () => {
    const calls = [];
    const fakeSpawn = (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "-l" && args[1] === "-v") {
        return {
          status: 0,
          stdout: utf16leBuffer(
            "  NAME             STATE           VERSION\r\n" +
              "* RockyLinux-10    Running         2\r\n" +
              "  Ubuntu-24.04     Stopped         2\r\n"
          ),
          stderr: Buffer.alloc(0),
        };
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const { result } = captureConsole(() =>
      wslGate.main(["--clippy-only"], "\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\Hitch", {
        platform: "win32",
        existsSync: () => true,
        spawnSync: fakeSpawn,
      })
    );

    assert.equal(result, 0);
    const runCall = calls.find((c) => c.args[0] === "-d");
    assert.ok(runCall, "expected wsl.exe -d invocation");
    assert.equal(runCall.args[1], "Ubuntu-24.04", "must bind to UNC distro Ubuntu-24.04, not RockyLinux-10");
  });

  it("allows case-insensitive --distro match against UNC distro and rejects mismatched --distro", () => {
    const validCalls = [];
    const fakeSpawnValid = (cmd, args) => {
      validCalls.push({ cmd, args });
      if (args[0] === "-l" && args[1] === "-v") {
        return {
          status: 0,
          stdout: utf16leBuffer(
            "  NAME             STATE           VERSION\r\n" +
              "  Ubuntu-24.04     Running         2\r\n"
          ),
          stderr: Buffer.alloc(0),
        };
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const ok = captureConsole(() =>
      wslGate.main(
        ["--distro", "ubuntu-24.04", "--clippy-only"],
        "\\\\wsl$\\Ubuntu-24.04\\home\\dev\\Hitch",
        {
          platform: "win32",
          existsSync: () => true,
          spawnSync: fakeSpawnValid,
        }
      )
    );
    assert.equal(ok.result, 0);
    assert.equal(validCalls.find((c) => c.args[0] === "-d")?.args[1], "Ubuntu-24.04");

    const mismatchCalls = [];
    const fakeSpawnMismatch = (cmd, args) => {
      mismatchCalls.push({ cmd, args });
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const bad = captureConsole(() =>
      wslGate.main(
        ["--distro", "RockyLinux-10", "--clippy-only"],
        "\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\Hitch",
        {
          platform: "win32",
          existsSync: () => true,
          spawnSync: fakeSpawnMismatch,
        }
      )
    );
    assert.notEqual(bad.result, 0, "mismatched UNC distro and --distro must fail");
    assert.match(bad.errors, /Ubuntu-24\.04.*RockyLinux-10|RockyLinux-10.*Ubuntu-24\.04/i);
    assert.equal(
      mismatchCalls.some((c) => c.args[0] === "-d"),
      false,
      "must never launch wsl.exe -d when UNC distro conflicts with --distro"
    );
  });
});

describe("P1-3: wsl -l -v UTF-16LE parsing and strict WSL2 version enforcement", () => {
  it("decodes UTF-16LE wsl -l -v output, strips NUL and leading *, and parses (name, state, version)", () => {
    assert.equal(typeof wslGate.parseWslVerboseList, "function", "parseWslVerboseList should be exported");

    const buf = utf16leBuffer(
      "  NAME                   STATE           VERSION\r\n" +
        "* RockyLinux-10          Running         2\r\n" +
        "  Ubuntu-18.04           Stopped         1\r\n" +
        "  docker-desktop         Running         2\r\n",
      { bom: true }
    );
    const parsed = wslGate.parseWslVerboseList(buf);
    assert.deepEqual(parsed, [
      { name: "RockyLinux-10", state: "Running", version: 2, isDefault: true },
      { name: "Ubuntu-18.04", state: "Stopped", version: 1, isDefault: false },
      { name: "docker-desktop", state: "Running", version: 2, isDefault: false },
    ]);
  });

  it("auto-selection skips WSL1 distributions and fails with WSL2 upgrade guidance when only WSL1 exists", () => {
    const mixedCalls = [];
    const mixedSpawn = (cmd, args) => {
      mixedCalls.push({ cmd, args });
      if (args[0] === "-l" && args[1] === "-v") {
        return {
          status: 0,
          stdout: utf16leBuffer(
            "  NAME             STATE           VERSION\r\n" +
              "* RockyLinux-8     Stopped         1\r\n" +
              "  Ubuntu-24.04     Running         2\r\n"
          ),
          stderr: Buffer.alloc(0),
        };
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const mixed = captureConsole(() =>
      wslGate.main(["--clippy-only"], "E:\\WorkSpace\\Hitch", {
        platform: "win32",
        existsSync: () => true,
        spawnSync: mixedSpawn,
      })
    );
    assert.equal(mixed.result, 0);
    assert.ok(
      mixedCalls.some((c) => c.cmd === "wsl.exe" && c.args[0] === "-l" && c.args[1] === "-v"),
      "must probe distros via wsl.exe -l -v"
    );
    assert.equal(
      mixedCalls.find((c) => c.args[0] === "-d")?.args[1],
      "Ubuntu-24.04",
      "must skip WSL1 RockyLinux-8 and pick WSL2 Ubuntu-24.04"
    );

    const wsl1OnlyCalls = [];
    const wsl1OnlySpawn = (cmd, args) => {
      wsl1OnlyCalls.push({ cmd, args });
      if (args[0] === "-l" && args[1] === "-v") {
        return {
          status: 0,
          stdout: utf16leBuffer(
            "  NAME             STATE           VERSION\r\n" +
              "* Ubuntu-20.04     Stopped         1\r\n" +
              "  docker-desktop   Running         2\r\n"
          ),
          stderr: Buffer.alloc(0),
        };
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const onlyWsl1 = captureConsole(() =>
      wslGate.main(["--clippy-only"], "E:\\WorkSpace\\Hitch", {
        platform: "win32",
        existsSync: () => true,
        spawnSync: wsl1OnlySpawn,
      })
    );
    assert.notEqual(onlyWsl1.result, 0);
    assert.match(onlyWsl1.errors, /WSL1.*WSL2|--set-version/i);
    assert.equal(wsl1OnlyCalls.some((c) => c.args[0] === "-d"), false);
  });

  it("rejects explicitly specified --distro or UNC distro when it is WSL1", () => {
    const calls = [];
    const fakeSpawn = (cmd, args) => {
      calls.push({ cmd, args });
      if (args[0] === "-l" && args[1] === "-v") {
        return {
          status: 0,
          stdout: utf16leBuffer(
            "  NAME             STATE           VERSION\r\n" +
              "* Legacy-Ubuntu    Running         1\r\n" +
              "  RockyLinux-10    Running         2\r\n"
          ),
          stderr: Buffer.alloc(0),
        };
      }
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const explicitRes = captureConsole(() =>
      wslGate.main(["--distro", "Legacy-Ubuntu", "--clippy-only"], "E:\\WorkSpace\\Hitch", {
        platform: "win32",
        existsSync: () => true,
        spawnSync: fakeSpawn,
      })
    );
    assert.notEqual(explicitRes.result, 0);
    assert.match(explicitRes.errors, /Legacy-Ubuntu.*WSL1|WSL2|--set-version/i);
    assert.equal(calls.some((c) => c.args[0] === "-d"), false);

    const uncRes = captureConsole(() =>
      wslGate.main(["--clippy-only"], "\\\\wsl.localhost\\Legacy-Ubuntu\\home\\dev\\Hitch", {
        platform: "win32",
        existsSync: () => true,
        spawnSync: fakeSpawn,
      })
    );
    assert.notEqual(uncRes.result, 0);
    assert.match(uncRes.errors, /Legacy-Ubuntu.*WSL1|WSL2|--set-version/i);
    assert.equal(calls.some((c) => c.args[0] === "-d"), false);
  });
});

describe("P1-4: preserve real non-zero exit codes from probe and child commands", () => {
  it("propagates exact non-zero exit code (e.g. 37) when wsl.exe -l -v probe fails", () => {
    const fakeSpawn = () => ({
      status: 37,
      stdout: Buffer.alloc(0),
      stderr: utf16leBuffer("WSL service unavailable\r\n"),
    });

    const { result, errors } = captureConsole(() =>
      wslGate.main(["--clippy-only"], "E:\\WorkSpace\\Hitch", {
        platform: "win32",
        existsSync: () => true,
        spawnSync: fakeSpawn,
      })
    );

    assert.equal(result, 37, `expected probe exit code 37 to be preserved, got ${result}`);
    assert.match(errors, /37/);
  });

  it("propagates exact non-zero exit code (e.g. 37) when wsl.exe child execution fails", () => {
    const fakeSpawn = (cmd, args) => {
      if (args[0] === "-l" && args[1] === "-v") {
        return {
          status: 0,
          stdout: utf16leBuffer(
            "  NAME             STATE           VERSION\r\n" +
              "* RockyLinux-10    Running         2\r\n"
          ),
          stderr: Buffer.alloc(0),
        };
      }
      return { status: 37, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    };

    const { result } = captureConsole(() =>
      wslGate.main(["--clippy-only"], "E:\\WorkSpace\\Hitch", {
        platform: "win32",
        existsSync: () => true,
        spawnSync: fakeSpawn,
      })
    );

    assert.equal(result, 37);
  });

  it("propagates exact non-zero exit code (e.g. 42) when Linux bash execution fails", () => {
    const fakeSpawn = () => ({
      status: 42,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
    });

    const { result } = captureConsole(() =>
      wslGate.main(["--clippy-only"], "/home/dev/Hitch", {
        platform: "linux",
        existsSync: () => true,
        spawnSync: fakeSpawn,
      })
    );

    assert.equal(result, 42);
  });
});

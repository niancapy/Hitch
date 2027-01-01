#!/usr/bin/env node
// Local one-command desktop installer builder for Hitch.
// Builds @hitch/web, compiles hitchd release sidecar, builds the platform Tauri v2
// installer (NSIS .exe on Windows, DMG on macOS, AppImage+deb on Linux), collects
// canonically named output into dist-desktop/, and cleans up temporary staging files.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ROOT,
  buildTauriConfigOverlay,
  checkVersions,
  collectDesktopBundles,
  normalizeArch,
  normalizePlatform,
  resolveWindowsShim,
} from "./package-release.mjs";

function resolveRustTarget(platform, arch) {
  if (platform === "windows" && arch === "x64") return "x86_64-pc-windows-msvc";
  if (platform === "windows" && arch === "arm64") return "aarch64-pc-windows-msvc";
  if (platform === "macos" && arch === "arm64") return "aarch64-apple-darwin";
  if (platform === "macos" && arch === "x64") return "x86_64-apple-darwin";
  if (platform === "linux" && arch === "x64") return "x86_64-unknown-linux-gnu";
  if (platform === "linux" && arch === "arm64") return "aarch64-unknown-linux-gnu";
  throw new Error(`Unsupported target triple for ${platform}/${arch}`);
}

function defaultBundlesForPlatform(platform) {
  if (platform === "windows") return "nsis";
  if (platform === "macos") return "dmg";
  if (platform === "linux") return "appimage,deb";
  throw new Error(`Unsupported platform: ${platform}`);
}

function runCommand(cmd, args, cwd) {
  const isWindows = process.platform === "win32";
  if (isWindows && cmd === "pnpm") {
    console.log(`\n> pnpm ${args.join(" ")}`);
    const res = spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm.cmd", ...args], {
      cwd,
      stdio: "inherit",
    });
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`Command failed (${res.status}): pnpm ${args.join(" ")}`);
    }
    return;
  }
  console.log(`\n> ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): ${cmd} ${args.join(" ")}`);
  }
}

export function buildLocalDesktop({
  rootDir = DEFAULT_ROOT,
  outDir = path.join(DEFAULT_ROOT, "dist-desktop"),
  bundles = null,
  skipWeb = false,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedOutDir = path.resolve(outDir);
  const platform = normalizePlatform(process.platform);
  const arch = normalizeArch(process.arch);
  const target = resolveRustTarget(platform, arch);
  const selectedBundles = bundles ?? defaultBundlesForPlatform(platform);
  const binExt = platform === "windows" ? ".exe" : "";

  const { version } = checkVersions({ rootDir: resolvedRoot });
  console.log(`Packaging Hitch v${version} (${platform}-${arch}, bundles: ${selectedBundles})`);

  if (!skipWeb) {
    runCommand("pnpm", ["--filter", "@hitch/web", "build"], resolvedRoot);
  }

  runCommand("cargo", ["build", "-p", "hitchd-bin", "--release", "--locked", "--target", target], resolvedRoot);

  const builtHitchd = path.join(resolvedRoot, "target", target, "release", `hitchd${binExt}`);
  if (!fs.existsSync(builtHitchd)) {
    throw new Error(`Built hitchd binary not found: ${builtHitchd}`);
  }

  const sidecarDir = path.join(resolvedRoot, "packages", "desktop", "src-tauri", "binaries");
  const stagedSidecar = path.join(sidecarDir, `hitchd-${target}${binExt}`);
  const shim = platform === "windows" ? resolveWindowsShim(builtHitchd) : null;
  const stagedShim = path.join(sidecarDir, `hitch-${target}.exe`);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hitch-desktop-local-"));
  const overlayPath = path.join(tempDir, "tauri-release-overlay.json");

  fs.mkdirSync(sidecarDir, { recursive: true });
  try {
    fs.copyFileSync(builtHitchd, stagedSidecar);
    if (shim) fs.copyFileSync(shim, stagedShim);
    else fs.chmodSync(stagedSidecar, 0o755);

    const overlay = buildTauriConfigOverlay({
      rootDir: resolvedRoot,
      platform,
      version,
      sidecar: true,
    });
    fs.writeFileSync(overlayPath, `${JSON.stringify(overlay, null, 2)}\n`, "utf8");

    const desktopDir = path.join(resolvedRoot, "packages", "desktop");
    runCommand(
      "pnpm",
      [
        "dlx",
        "@tauri-apps/cli@2",
        "build",
        "--target",
        target,
        "--bundles",
        selectedBundles,
        "--config",
        overlayPath,
        "--",
        "--locked",
      ],
      desktopDir
    );

    const bundleDir = path.join(
      resolvedRoot,
      "packages",
      "desktop",
      "src-tauri",
      "target",
      target,
      "release",
      "bundle"
    );
    const collected = collectDesktopBundles({
      rootDir: resolvedRoot,
      bundleDir,
      platform,
      arch,
      outDir: resolvedOutDir,
      version,
      expectedBundles: selectedBundles,
    });

    if (platform === "macos") {
      // Spotlight also indexes Tauri's intermediate app after the DMG is installed.
      fs.rmSync(path.join(bundleDir, "macos", "Hitch.app"), { recursive: true, force: true });
    }

    console.log("\nDesktop installer(s) ready:");
    for (const art of collected.artifacts) {
      console.log(`  - ${art.destPath}`);
      console.log(`    SHA-256: ${art.sha256}`);
    }
    console.log(`  - ${collected.manifestPath}`);
    return collected;
  } finally {
    fs.rmSync(stagedSidecar, { force: true });
    if (shim) fs.rmSync(stagedShim, { force: true });
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let outDir = path.join(DEFAULT_ROOT, "dist-desktop");
  let bundles = null;
  let skipWeb = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out-dir" && args[i + 1]) {
      outDir = args[++i];
    } else if (args[i] === "--bundles" && args[i + 1]) {
      bundles = args[++i];
    } else if (args[i] === "--skip-web") {
      skipWeb = true;
    } else if (args[i] === "--help" || args[i] === "-h") {
      console.log("Usage: node scripts/package-desktop-local.mjs [--out-dir <dir>] [--bundles <csv>] [--skip-web]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${args[i]}`);
      process.exit(2);
    }
  }

  try {
    buildLocalDesktop({ outDir, bundles, skipWeb });
  } catch (error) {
    console.error(`package-desktop-local error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

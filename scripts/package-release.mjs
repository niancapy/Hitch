#!/usr/bin/env node
// Zero-dep Hitch v2.0 release version validator, packager, and checksum tool.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ROOT = path.resolve(SCRIPT_DIR, "..");

export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const ARTIFACT_NAME_RE =
  /^(hitch|hitchd)-\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?-(windows|macos|linux)-(x64|arm64)\.(exe|dmg|app\.tar\.gz|AppImage|deb|zip|tar\.gz)$/;
export const ARTIFACT_PARSE_RE =
  /^(hitch|hitchd)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(windows|macos|linux)-(x64|arm64)\.(exe|dmg|app\.tar\.gz|AppImage|deb|zip|tar\.gz)$/;

const ALLOWED_EXTENSIONS = {
  hitch: {
    windows: ["exe"],
    macos: ["dmg", "app.tar.gz"],
    linux: ["AppImage", "deb"],
  },
  hitchd: {
    windows: ["zip"],
    macos: ["tar.gz"],
    linux: ["tar.gz"],
  },
};

const DESKTOP_BUNDLE_SUBDIRS = {
  windows: [{ bundle: "nsis", subdir: "nsis", ext: "exe" }],
  macos: [
    { bundle: "dmg", subdir: "dmg", ext: "dmg" },
    { bundle: "app", subdir: "macos", ext: "app.tar.gz" },
  ],
  linux: [
    { bundle: "appimage", subdir: "appimage", ext: "AppImage" },
    { bundle: "deb", subdir: "deb", ext: "deb" },
  ],
};

const EXT_CANONICAL = new Map([
  ["exe", "exe"],
  ["dmg", "dmg"],
  ["app.tar.gz", "app.tar.gz"],
  ["appimage", "AppImage"],
  ["deb", "deb"],
  ["zip", "zip"],
  ["tar.gz", "tar.gz"],
]);

export function normalizePlatform(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Unsupported platform: ${String(raw)}`);
  }
  const key = raw.trim().toLowerCase();
  if (key === "win32" || key === "win" || key === "windows") return "windows";
  if (key === "darwin" || key === "mac" || key === "macos" || key === "osx") return "macos";
  if (key === "linux") return "linux";
  throw new Error(`Unsupported platform: ${raw}`);
}

export function normalizeArch(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Unsupported architecture: ${String(raw)}`);
  }
  const key = raw.trim().toLowerCase();
  if (key === "x64" || key === "x86_64" || key === "amd64") return "x64";
  if (key === "arm64" || key === "aarch64") return "arm64";
  throw new Error(`Unsupported architecture: ${raw}`);
}

function normalizeExt(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Unsupported extension: ${String(raw)}`);
  }
  const stripped = raw.trim().replace(/^\.+/, "");
  const canonical = EXT_CANONICAL.get(stripped.toLowerCase());
  if (!canonical) {
    throw new Error(`Unsupported extension: ${raw}`);
  }
  return canonical;
}

export function parseArtifactName(fileName) {
  if (typeof fileName !== "string" || fileName.includes("/") || fileName.includes("\\")) {
    return null;
  }
  if (!ARTIFACT_NAME_RE.test(fileName)) return null;
  const match = fileName.match(ARTIFACT_PARSE_RE);
  if (!match) return null;
  const [, name, version, platform, arch, ext] = match;
  const allowed = ALLOWED_EXTENSIONS[name]?.[platform];
  if (!allowed || !allowed.includes(ext)) return null;
  return { name, version, platform, arch, ext };
}

export function validateArtifactName(fileName) {
  return parseArtifactName(fileName) !== null;
}

export function formatArtifactName({ name, version, platform, arch, ext }) {
  if (name !== "hitch" && name !== "hitchd") {
    throw new Error(`Unsupported artifact product name: ${String(name)} (expected "hitch" or "hitchd")`);
  }
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(`Invalid semantic version: ${String(version)}`);
  }
  const normPlatform = normalizePlatform(platform);
  const normArch = normalizeArch(arch);
  const normExt = normalizeExt(ext);
  const allowed = ALLOWED_EXTENSIONS[name]?.[normPlatform] ?? [];
  if (!allowed.includes(normExt)) {
    throw new Error(
      `Extension ".${normExt}" is not valid for ${name} on ${normPlatform} (allowed: ${allowed.join(", ")})`
    );
  }
  const fileName = `${name}-${version}-${normPlatform}-${normArch}.${normExt}`;
  if (!validateArtifactName(fileName)) {
    throw new Error(`Formatted artifact name failed validation: ${fileName}`);
  }
  return fileName;
}

function stripTomlComment(line) {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === "\\") {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
    } else if (!inDouble && ch === "'") {
      inSingle = !inSingle;
    } else if (!inDouble && !inSingle && ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

export function readTomlSectionString(tomlContent, sectionName, key) {
  let currentSection = "";
  for (const rawLine of tomlContent.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const secMatch = line.match(/^\[([^\]]+)\]$/);
    if (secMatch) {
      currentSection = secMatch[1].trim();
      continue;
    }
    if (currentSection !== sectionName) continue;
    const kvMatch = line.match(/^([A-Za-z0-9_-]+)\s*=\s*"([^"]+)"\s*$/);
    if (kvMatch && kvMatch[1] === key) {
      return kvMatch[2].trim();
    }
  }
  return null;
}

function readJsonVersion(filePath) {
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (typeof data.version !== "string" || !data.version.trim()) {
    throw new Error(`Missing "version" field in ${filePath}`);
  }
  return data.version.trim();
}

export function checkVersions({ rootDir = DEFAULT_ROOT, tag = null } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const targets = [
    {
      relPath: "Cargo.toml",
      read: (p) => readTomlSectionString(fs.readFileSync(p, "utf8"), "workspace.package", "version"),
    },
    { relPath: "package.json", read: readJsonVersion },
    { relPath: "packages/desktop/package.json", read: readJsonVersion },
    {
      relPath: "packages/desktop/src-tauri/Cargo.toml",
      read: (p) => readTomlSectionString(fs.readFileSync(p, "utf8"), "package", "version"),
    },
    { relPath: "packages/desktop/src-tauri/tauri.conf.json", read: readJsonVersion },
  ];

  // Also check any additional workspace packages under packages/*/package.json if present.
  const packagesDir = path.join(resolvedRoot, "packages");
  if (fs.existsSync(packagesDir) && fs.statSync(packagesDir).isDirectory()) {
    const extraPkgs = fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => `packages/${d.name}/package.json`)
      .filter((rel) => rel !== "packages/desktop/package.json")
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const relPath of extraPkgs) {
      const fullPath = path.join(resolvedRoot, relPath);
      if (fs.existsSync(fullPath)) {
        targets.push({ relPath, read: readJsonVersion });
      }
    }
  }

  const found = [];
  for (const target of targets) {
    const absPath = path.join(resolvedRoot, target.relPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Required version manifest not found: ${target.relPath}`);
    }
    const version = target.read(absPath);
    if (!version) {
      throw new Error(`Could not extract version from ${target.relPath}`);
    }
    if (!SEMVER_RE.test(version)) {
      throw new Error(`Invalid semantic version "${version}" in ${target.relPath}`);
    }
    found.push({ path: target.relPath, version });
  }

  const expectedVersion = found[0].version;
  const drifts = found.filter((item) => item.version !== expectedVersion);
  if (drifts.length > 0) {
    const detail = found.map((item) => `  - ${item.path}: ${item.version}`).join("\n");
    throw new Error(`Version drift detected across repository manifests:\n${detail}`);
  }

  let normalizedTag = null;
  if (tag !== null && tag !== undefined && String(tag).trim() !== "") {
    normalizedTag = String(tag).trim().replace(/^refs\/tags\//, "");
    const expectedTag = `v${expectedVersion}`;
    if (normalizedTag !== expectedTag) {
      throw new Error(
        `Tag mismatch: expected "${expectedTag}" to match repository version ${expectedVersion}, got "${normalizedTag}"`
      );
    }
  }

  return {
    version: expectedVersion,
    files: found,
    tag: normalizedTag,
  };
}

export function sha256File(filePath) {
  const hash = createHash("sha256");
  const fd = fs.openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(64 * 1024);
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest("hex");
}

function asciiSort(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function readExistingChecksums(manifestPath) {
  const map = new Map();
  if (!fs.existsSync(manifestPath)) return map;
  const lines = fs.readFileSync(manifestPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([0-9a-f]{64})  (.+)$/);
    if (!match) {
      throw new Error(`Malformed line in ${manifestPath}: ${rawLine}`);
    }
    const [, digest, fileName] = match;
    if (!validateArtifactName(fileName)) {
      throw new Error(`Invalid artifact name in ${manifestPath}: ${fileName}`);
    }
    map.set(fileName, digest);
  }
  return map;
}

function writeManifestEntries(manifestPath, entryMap) {
  const sortedNames = [...entryMap.keys()].sort(asciiSort);
  const content = sortedNames.map((name) => `${entryMap.get(name)}  ${name}`).join("\n") + "\n";
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, content, "utf8");
  return sortedNames.map((fileName) => ({ fileName, sha256: entryMap.get(fileName) }));
}

export function updateChecksumsFile(manifestPath, newEntries) {
  const map = readExistingChecksums(manifestPath);
  for (const { fileName, sha256 } of newEntries) {
    if (!validateArtifactName(fileName)) {
      throw new Error(`Refusing to record non-compliant artifact name in checksums: ${fileName}`);
    }
    if (!/^[0-9a-f]{64}$/.test(sha256)) {
      throw new Error(`Invalid SHA-256 digest for ${fileName}: ${sha256}`);
    }
    map.set(fileName, sha256);
  }
  return writeManifestEntries(manifestPath, map);
}

export function writeChecksums({ dir, outputPath = null, expectedVersion = null }) {
  const resolvedDir = path.resolve(dir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Artifact directory does not exist: ${resolvedDir}`);
  }
  const manifestPath = outputPath ? path.resolve(outputPath) : path.join(resolvedDir, "SHA256SUMS.txt");
  const manifestBase = path.basename(manifestPath);

  const entries = fs.readdirSync(resolvedDir, { withFileTypes: true });
  const invalidEntries = [];
  const validFiles = [];

  for (const entry of entries) {
    if (entry.name === manifestBase && path.resolve(resolvedDir, entry.name) === manifestPath) {
      continue;
    }
    if (!entry.isFile()) {
      invalidEntries.push(`${entry.name} (not a regular file)`);
      continue;
    }
    // Allow Tauri updater manifest and valid companion .sig files alongside release binaries.
    if (entry.name === "latest.json") {
      continue;
    }
    if (entry.name.endsWith(".sig")) {
      const baseName = entry.name.slice(0, -4);
      const baseParsed = parseArtifactName(baseName);
      if (
        baseParsed?.name === "hitch" &&
        (!expectedVersion || baseParsed.version === expectedVersion) &&
        fs.existsSync(path.join(resolvedDir, baseName))
      ) {
        continue;
      }
      invalidEntries.push(entry.name);
      continue;
    }
    const parsed = parseArtifactName(entry.name);
    if (!parsed) {
      invalidEntries.push(entry.name);
      continue;
    }
    if (expectedVersion && parsed.version !== expectedVersion) {
      invalidEntries.push(`${entry.name} (version ${parsed.version} != ${expectedVersion})`);
      continue;
    }
    validFiles.push(entry.name);
  }

  if (invalidEntries.length > 0) {
    throw new Error(
      `Rejected non-compliant release artifact(s) in ${resolvedDir}:\n${invalidEntries
        .sort(asciiSort)
        .map((n) => `  - ${n}`)
        .join("\n")}`
    );
  }
  if (validFiles.length === 0) {
    throw new Error(`No valid release artifacts found in ${resolvedDir}`);
  }

  validFiles.sort(asciiSort);
  const entryMap = new Map();
  for (const fileName of validFiles) {
    entryMap.set(fileName, sha256File(path.join(resolvedDir, fileName)));
  }
  const written = writeManifestEntries(manifestPath, entryMap);
  return { manifestPath, entries: written };
}

export function verifyChecksums(manifestPath) {
  const resolvedManifest = path.resolve(manifestPath);
  const dir = path.dirname(resolvedManifest);
  const map = readExistingChecksums(resolvedManifest);
  if (map.size === 0) {
    throw new Error(`Checksum manifest is empty: ${resolvedManifest}`);
  }
  const verified = [];
  for (const [fileName, expectedHash] of map.entries()) {
    const filePath = path.join(dir, fileName);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing artifact listed in ${resolvedManifest}: ${fileName}`);
    }
    const actualHash = sha256File(filePath);
    if (actualHash !== expectedHash) {
      throw new Error(
        `Checksum mismatch for ${fileName}: expected ${expectedHash}, got ${actualHash}`
      );
    }
    verified.push({ fileName, sha256: actualHash });
  }
  return { ok: true, verified };
}

function createZipArchive(stageDir, fileNames, archivePath) {
  const resolvedArchive = path.resolve(archivePath);
  fs.rmSync(resolvedArchive, { force: true });

  if (process.platform === "win32") {
    try {
      execFileSync("tar", ["-a", "-cf", resolvedArchive, "-C", stageDir, ...fileNames], {
        stdio: "pipe",
      });
      return;
    } catch {
      const psFiles = fileNames
        .map((name) => `'${path.join(stageDir, name).replace(/'/g, "''")}'`)
        .join(", ");
      const psDest = `'${resolvedArchive.replace(/'/g, "''")}'`;
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `Compress-Archive -Path @(${psFiles}) -DestinationPath ${psDest} -Force`,
        ],
        { stdio: "pipe" }
      );
      return;
    }
  }

  try {
    execFileSync("zip", ["-q", resolvedArchive, ...fileNames], {
      cwd: stageDir,
      stdio: "pipe",
    });
    return;
  } catch {
    execFileSync(
      "python3",
      [
        "-c",
        "import sys, zipfile, os; dest=sys.argv[1]; files=sys.argv[2:]; z=zipfile.ZipFile(dest,'w',zipfile.ZIP_DEFLATED)\nfor f in files: z.write(f, os.path.basename(f))\nz.close()",
        resolvedArchive,
        ...fileNames,
      ],
      { cwd: stageDir, stdio: "pipe" }
    );
  }
}

function createTarGzArchive(stageDir, fileNames, archivePath) {
  const resolvedArchive = path.resolve(archivePath);
  fs.rmSync(resolvedArchive, { force: true });
  execFileSync("tar", ["-czf", resolvedArchive, "-C", stageDir, ...fileNames], {
    stdio: "pipe",
  });
}

export function resolveWindowsShim(daemon, shimBinary) {
  const file = path.resolve(shimBinary ?? path.join(path.dirname(daemon), "hitch.exe"));
  const shim = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!shim?.isFile()) throw new Error(`Required hitch.exe shim not found: ${file}`);
  const binary = fs.statSync(daemon, { bigint: true });
  if (shim.dev === binary.dev && shim.ino === binary.ino) {
    throw new Error("hitch.exe and hitchd.exe resolve to the same file");
  }
  if (shim.size === 0n || shim.size >= binary.size) {
    throw new Error("hitch.exe must be nonempty and smaller than hitchd.exe");
  }
  if (shim.size > 2n * 1024n * 1024n) throw new Error("hitch.exe is too large (maximum 2 MiB)");
  return file;
}

function stageExecutable(source, dest) {
  fs.copyFileSync(source, dest);
  try {
    fs.chmodSync(dest, 0o755);
  } catch (err) {
    if (process.platform !== "win32") throw err;
  }
}

export function packageHitchd({
  rootDir = DEFAULT_ROOT,
  binaryPath,
  shimBinary,
  platform = process.platform,
  arch = process.arch,
  outDir,
  version = null,
  licensePath = null,
  guardPath = null,
}) {
  if (!binaryPath) throw new Error("--binary is required for --kind hitchd");
  if (!outDir) throw new Error("--out-dir is required for --kind hitchd");

  const resolvedRoot = path.resolve(rootDir);
  const resolvedVersion = version ?? checkVersions({ rootDir: resolvedRoot }).version;
  const normPlatform = normalizePlatform(platform);
  const normArch = normalizeArch(arch);
  const ext = normPlatform === "windows" ? "zip" : "tar.gz";

  const resolvedBinary = path.resolve(binaryPath);
  const resolvedLicense = path.resolve(licensePath ?? path.join(resolvedRoot, "LICENSE"));
  const resolvedGuard = path.resolve(
    guardPath ?? path.join(resolvedRoot, "runtime-assets", "pi-extensions", "hitchd-guard.ts")
  );
  const resolvedOutDir = path.resolve(outDir);

  for (const [label, p] of [
    ["hitchd binary", resolvedBinary],
    ["LICENSE", resolvedLicense],
    ["hitchd-guard.ts", resolvedGuard],
  ]) {
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) {
      throw new Error(`Required ${label} file not found: ${p}`);
    }
  }

  const licenseText = fs.readFileSync(resolvedLicense, "utf8");
  if (!licenseText.includes("MITNC-1.1")) {
    throw new Error(`LICENSE file does not appear to be MITNC-1.1: ${resolvedLicense}`);
  }

  const fileName = formatArtifactName({
    name: "hitchd",
    version: resolvedVersion,
    platform: normPlatform,
    arch: normArch,
    ext,
  });

  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const archivePath = path.join(resolvedOutDir, fileName);
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hitch-pkg-hitchd-"));

  try {
    const stagedBinName = normPlatform === "windows" ? "hitchd.exe" : "hitchd";
    const stagedFiles = [stagedBinName, "LICENSE", "hitchd-guard.ts"];
    const stagedBin = path.join(stageDir, stagedBinName);
    if (ext === "zip") fs.copyFileSync(resolvedBinary, stagedBin);
    else stageExecutable(resolvedBinary, stagedBin);
    fs.copyFileSync(resolvedLicense, path.join(stageDir, "LICENSE"));
    fs.copyFileSync(resolvedGuard, path.join(stageDir, "hitchd-guard.ts"));

    if (ext === "zip") {
      const shim = resolveWindowsShim(resolvedBinary, shimBinary);
      fs.copyFileSync(shim, path.join(stageDir, "hitch.exe"));
      stagedFiles.push("hitch.exe");
      createZipArchive(stageDir, stagedFiles, archivePath);
    } else {
      fs.symlinkSync("hitchd", path.join(stageDir, "hitch"));
      const helper = path.join(resolvedRoot, "packages/desktop/src-tauri/cli/install-hitch");
      stageExecutable(helper, path.join(stageDir, "install-hitch"));
      stagedFiles.push("hitch", "install-hitch");
      createTarGzArchive(stageDir, stagedFiles, archivePath);
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  const sha256 = sha256File(archivePath);
  const manifestPath = path.join(resolvedOutDir, "SHA256SUMS.txt");
  updateChecksumsFile(manifestPath, [{ fileName, sha256 }]);

  return { archivePath, fileName, sha256, manifestPath };
}

const WIX_PRERELEASE_CHANNELS = new Map([
  ["dev", { offset: 0, max: 2999 }],
  ["nightly", { offset: 3000, max: 2999 }],
  ["canary", { offset: 6000, max: 2999 }],
  ["alpha", { offset: 10000, max: 9999 }],
  ["beta", { offset: 20000, max: 9999 }],
  ["rc", { offset: 30000, max: 9999 }],
]);
const WIX_STABLE_BUILD = 65535;
const WIX_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
const NON_NEG_CANONICAL_INT_RE = /^(?:0|[1-9]\d*)$/;

export function toWindowsWixVersion(semverVersion) {
  if (typeof semverVersion !== "string" || !SEMVER_RE.test(semverVersion)) {
    throw new Error(`Invalid semantic version for WiX: ${String(semverVersion)}`);
  }
  const match = semverVersion.match(WIX_SEMVER_RE);
  if (!match) {
    throw new Error(`Invalid semantic version for WiX (leading zeros not allowed): ${semverVersion}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] ?? null;

  if (!Number.isSafeInteger(major) || major < 0 || major > 255) {
    throw new Error(`WiX major version out of range (0..255): ${semverVersion}`);
  }
  if (!Number.isSafeInteger(minor) || minor < 0 || minor > 255) {
    throw new Error(`WiX minor version out of range (0..255): ${semverVersion}`);
  }
  if (!Number.isSafeInteger(patch) || patch < 0 || patch > 65535) {
    throw new Error(`WiX patch version out of range (0..65535): ${semverVersion}`);
  }

  if (!prerelease) {
    return `${major}.${minor}.${patch}.${WIX_STABLE_BUILD}`;
  }

  const parts = prerelease.split(".");
  if (parts.length !== 2) {
    throw new Error(
      `Unsupported WiX prerelease format "${prerelease}" in ${semverVersion} (expected "<channel>.<n>")`
    );
  }

  const channel = parts[0].toLowerCase();
  const channelSpec = WIX_PRERELEASE_CHANNELS.get(channel);
  if (!channelSpec) {
    const supported = [...WIX_PRERELEASE_CHANNELS.keys()].join(", ");
    throw new Error(
      `Unsupported WiX prerelease channel "${parts[0]}" in ${semverVersion} (supported: ${supported})`
    );
  }

  const rawSeq = parts[1];
  if (!NON_NEG_CANONICAL_INT_RE.test(rawSeq)) {
    throw new Error(
      `Invalid WiX prerelease sequence "${rawSeq}" in ${semverVersion} (expected canonical non-negative integer without leading zeros)`
    );
  }

  const seq = Number(rawSeq);
  if (!Number.isSafeInteger(seq) || seq < 0 || seq > channelSpec.max) {
    throw new Error(
      `WiX prerelease sequence out of range for channel "${channel}" (0..${channelSpec.max}): ${semverVersion}`
    );
  }

  const build = channelSpec.offset + seq;
  return `${major}.${minor}.${patch}.${build}`;
}

export const DEFAULT_UPDATER_ENDPOINT =
  "https://github.com/niancapy/Hitch/releases/latest/download/latest.json";

export function buildTauriConfigOverlay({
  rootDir = DEFAULT_ROOT,
  platform = process.platform,
  version = null,
  sidecar = false,
  sidecarPath = "binaries/hitchd",
  hitchSidecarPath = "binaries/hitch",
  updaterPubkey = null,
  updaterEndpoints = null,
} = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const windows = normalizePlatform(platform) === "windows";
  const resolvedVersion = version ?? checkVersions({ rootDir: resolvedRoot }).version;
  if (typeof resolvedVersion !== "string" || !SEMVER_RE.test(resolvedVersion)) {
    throw new Error(`Invalid semantic version: ${String(resolvedVersion)}`);
  }

  const bundle = {};
  if (sidecar) {
    const paths = windows ? [sidecarPath, hitchSidecarPath] : [sidecarPath];
    bundle.externalBin = paths.map((p) => {
      if (typeof p !== "string" || !p.trim()) throw new Error(`Invalid sidecar path: ${String(p)}`);
      return p.trim();
    });
    if (!windows) bundle.resources = { "cli/install-hitch": "install-hitch" };
  }

  const overlay = { bundle };
  const trimmedPubkey = typeof updaterPubkey === "string" ? updaterPubkey.trim() : "";
  if (trimmedPubkey) {
    const endpoints = Array.isArray(updaterEndpoints)
      ? updaterEndpoints.map((e) => String(e).trim()).filter(Boolean)
      : typeof updaterEndpoints === "string" && updaterEndpoints.trim()
        ? updaterEndpoints
            .split(",")
            .map((e) => e.trim())
            .filter(Boolean)
        : [DEFAULT_UPDATER_ENDPOINT];
    if (endpoints.length === 0) {
      throw new Error("At least one updater endpoint is required when updaterPubkey is set");
    }
    bundle.createUpdaterArtifacts = true;
    overlay.plugins = {
      updater: {
        pubkey: trimmedPubkey,
        endpoints,
        windows: {
          installMode: "passive",
        },
      },
    };
  }
  return overlay;
}

function parseExpectedBundles(expectedBundles, normPlatform) {
  if (expectedBundles === null || expectedBundles === undefined) {
    return null;
  }
  const rawItems = Array.isArray(expectedBundles)
    ? expectedBundles
    : typeof expectedBundles === "string"
      ? expectedBundles.split(",")
      : null;
  if (!rawItems || rawItems.length === 0) {
    throw new Error(`--expected-bundles must be a non-empty comma-separated list`);
  }

  const platformSpecs = DESKTOP_BUNDLE_SUBDIRS[normPlatform];
  const byBundle = new Map(platformSpecs.map((spec) => [spec.bundle, spec]));
  const selected = [];
  const seen = new Set();

  for (const raw of rawItems) {
    const key = String(raw).trim().toLowerCase();
    if (!key) {
      throw new Error(`Empty entry in --expected-bundles: ${String(expectedBundles)}`);
    }
    const spec = byBundle.get(key);
    if (!spec) {
      throw new Error(
        `Unsupported expected bundle "${key}" for platform "${normPlatform}" (allowed: ${platformSpecs
          .map((s) => s.bundle)
          .join(", ")})`
      );
    }
    if (!seen.has(spec.bundle)) {
      seen.add(spec.bundle);
      selected.push(spec);
    }
  }
  return selected;
}

function matchDesktopInstallerExt(filePath, normPlatform) {
  const base = path.basename(filePath);
  // Ignore Tauri updater signatures and temporary macOS rw.*.dmg images.
  if (base.endsWith(".sig") || base.startsWith("rw.")) return null;

  const allowed = ALLOWED_EXTENSIONS.hitch[normPlatform];
  for (const ext of allowed) {
    if (ext === "AppImage") {
      if (base.endsWith(".AppImage")) return "AppImage";
    } else if (base.toLowerCase().endsWith(`.${ext}`)) {
      return ext;
    }
  }
  return null;
}

export function collectDesktopBundles({
  rootDir = DEFAULT_ROOT,
  bundleDir,
  platform = process.platform,
  arch = process.arch,
  outDir,
  version = null,
  expectedBundles = null,
}) {
  if (!bundleDir) throw new Error("--bundle-dir is required for --kind desktop");
  if (!outDir) throw new Error("--out-dir is required for --kind desktop");

  const resolvedRoot = path.resolve(rootDir);
  const resolvedBundleDir = path.resolve(bundleDir);
  const resolvedOutDir = path.resolve(outDir);

  if (!fs.existsSync(resolvedBundleDir) || !fs.statSync(resolvedBundleDir).isDirectory()) {
    throw new Error(`Tauri bundle directory does not exist: ${resolvedBundleDir}`);
  }

  const resolvedVersion = version ?? checkVersions({ rootDir: resolvedRoot }).version;
  const normPlatform = normalizePlatform(platform);
  const normArch = normalizeArch(arch);
  const expectedSpecs = parseExpectedBundles(expectedBundles, normPlatform);
  const targetSpecs = expectedSpecs ?? DESKTOP_BUNDLE_SUBDIRS[normPlatform];

  // Scan ONLY direct child files of standard Tauri bundle subdirectories
  // (e.g. nsis/, msi/, dmg/, appimage/, deb/) so helper directories like
  // bundle/appimage/tools/ or *.AppDir/ or *.app/ are never descended into.
  const candidates = new Map();
  for (const spec of targetSpecs) {
    const subDirPath = path.join(resolvedBundleDir, spec.subdir);
    if (!fs.existsSync(subDirPath) || !fs.statSync(subDirPath).isDirectory()) {
      continue;
    }
    for (const entry of fs.readdirSync(subDirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const filePath = path.join(subDirPath, entry.name);
      const ext = matchDesktopInstallerExt(filePath, normPlatform);
      if (ext !== spec.ext) continue;
      const list = candidates.get(ext) ?? [];
      list.push(filePath);
      candidates.set(ext, list);
    }
  }

  for (const [ext, files] of candidates.entries()) {
    if (files.length > 1) {
      throw new Error(
        `Ambiguous desktop installers for extension ".${ext}" in ${resolvedBundleDir}:\n${files
          .map((f) => `  - ${f}`)
          .join("\n")}`
      );
    }
  }

  if (expectedSpecs) {
    const missing = expectedSpecs
      .filter((spec) => (candidates.get(spec.ext)?.length ?? 0) === 0)
      .map((spec) => `${spec.bundle} (.${spec.ext} in ${spec.subdir}/)`);
    if (missing.length > 0) {
      throw new Error(
        `Missing expected desktop bundle(s) for ${normPlatform} in ${resolvedBundleDir}: ${missing.join(", ")}`
      );
    }
  } else if (candidates.size === 0) {
    throw new Error(
      `No desktop installers found for ${normPlatform} in ${resolvedBundleDir} (expected: ${ALLOWED_EXTENSIONS.hitch[normPlatform].join(", ")})`
    );
  }

  fs.mkdirSync(resolvedOutDir, { recursive: true });
  const artifacts = [];
  const checksumEntries = [];

  for (const ext of [...candidates.keys()].sort(asciiSort)) {
    const sourcePath = candidates.get(ext)[0];
    const fileName = formatArtifactName({
      name: "hitch",
      version: resolvedVersion,
      platform: normPlatform,
      arch: normArch,
      ext,
    });
    const destPath = path.join(resolvedOutDir, fileName);
    // Copy companion Tauri updater signature (.sig) if produced by a signed build.
    const sourceSigPath = `${sourcePath}.sig`;
    const hasSignature = fs.statSync(sourceSigPath, { throwIfNoEntry: false })?.isFile();
    if (ext === "app.tar.gz" && !hasSignature) {
      throw new Error(`Missing macOS updater signature: ${sourceSigPath}`);
    }
    fs.copyFileSync(sourcePath, destPath);
    let sigPath = null;
    if (hasSignature) {
      sigPath = `${destPath}.sig`;
      fs.copyFileSync(sourceSigPath, sigPath);
    }

    const sha256 = sha256File(destPath);
    artifacts.push({ sourcePath, destPath, sigPath, fileName, sha256 });
    checksumEntries.push({ fileName, sha256 });
  }

  const manifestPath = path.join(resolvedOutDir, "SHA256SUMS.txt");
  updateChecksumsFile(manifestPath, checksumEntries);

  return { artifacts, manifestPath };
}

const UPDATER_PLATFORM_KEY = {
  windows: { x64: "windows-x86_64", arm64: "windows-aarch64" },
  macos: { arm64: "darwin-aarch64", x64: "darwin-x86_64" },
  linux: { x64: "linux-x86_64", arm64: "linux-aarch64" },
};

const UPDATER_PREFERRED_EXT = {
  windows: "exe",
  macos: "app.tar.gz",
  linux: "AppImage",
};

export function generateUpdaterManifest({
  dir,
  version,
  repo = "niancapy/Hitch",
  tag = null,
  notes = "",
  pubDate = null,
  outputPath = null,
} = {}) {
  if (!dir) throw new Error("--dir is required for --kind updater-manifest");
  if (typeof version !== "string" || !SEMVER_RE.test(version)) {
    throw new Error(`Invalid semantic version: ${String(version)}`);
  }

  const resolvedDir = path.resolve(dir);
  if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
    throw new Error(`Artifact directory does not exist: ${resolvedDir}`);
  }

  const resolvedTag = tag ? String(tag).trim().replace(/^refs\/tags\//, "") : `v${version}`;
  const resolvedPubDate = pubDate ?? new Date().toISOString();
  const platforms = {};

  for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true }).sort((a, b) => asciiSort(a.name, b.name))) {
    if (!entry.isFile() || !entry.name.endsWith(".sig")) continue;
    const artifactName = entry.name.slice(0, -4);
    const parsed = parseArtifactName(artifactName);
    if (!parsed || parsed.name !== "hitch" || parsed.version !== version) continue;
    if (parsed.ext !== UPDATER_PREFERRED_EXT[parsed.platform]) continue;

    const artifactPath = path.join(resolvedDir, artifactName);
    if (!fs.existsSync(artifactPath)) {
      throw new Error(`Signature ${entry.name} is missing its companion artifact ${artifactName}`);
    }
    const signature = fs.readFileSync(path.join(resolvedDir, entry.name), "utf8").trim();
    if (!signature) {
      throw new Error(`Empty updater signature file: ${entry.name}`);
    }

    const platformKey = UPDATER_PLATFORM_KEY[parsed.platform]?.[parsed.arch];
    if (!platformKey) continue;
    platforms[platformKey] = {
      signature,
      url: `https://github.com/${repo}/releases/download/${resolvedTag}/${artifactName}`,
    };
  }

  if (Object.keys(platforms).length === 0) {
    throw new Error(`No signed Hitch desktop updater artifacts (*.sig) found in ${resolvedDir}`);
  }

  const manifest = {
    version,
    notes: String(notes ?? ""),
    pub_date: resolvedPubDate,
    platforms,
  };

  const destPath = outputPath ? path.resolve(outputPath) : path.join(resolvedDir, "latest.json");
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return { manifestPath: destPath, manifest };
}

function parseArgs(argv) {
  const opts = {
    checkVersion: false,
    kind: null,
    tag: null,
    root: DEFAULT_ROOT,
    binary: null,
    shim: null,
    bundleDir: null,
    expectedBundles: null,
    platform: process.platform,
    arch: process.arch,
    outDir: null,
    dir: null,
    output: null,
    version: null,
    license: null,
    guard: null,
    sidecar: false,
    updaterPubkey: null,
    updaterEndpoint: null,
    repo: "niancapy/Hitch",
    notes: "",
    pubDate: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      return argv[++i];
    };
    switch (arg) {
      case "--help":
      case "-h":
        opts.help = true;
        break;
      case "--check-version":
        opts.checkVersion = true;
        break;
      case "--kind":
        opts.kind = next();
        break;
      case "--tag":
        opts.tag = next();
        break;
      case "--root":
        opts.root = next();
        break;
      case "--binary":
        opts.binary = next();
        break;
      case "--shim":
        opts.shim = next();
        break;
      case "--bundle-dir":
        opts.bundleDir = next();
        break;
      case "--expected-bundles":
        opts.expectedBundles = next();
        break;
      case "--platform":
        opts.platform = next();
        break;
      case "--arch":
        opts.arch = next();
        break;
      case "--out-dir":
        opts.outDir = next();
        break;
      case "--dir":
        opts.dir = next();
        break;
      case "--output":
        opts.output = next();
        break;
      case "--version":
        opts.version = next();
        break;
      case "--license":
        opts.license = next();
        break;
      case "--guard":
        opts.guard = next();
        break;
      case "--sidecar":
        opts.sidecar = true;
        break;
      case "--updater-pubkey":
        opts.updaterPubkey = next();
        break;
      case "--updater-endpoint":
        opts.updaterEndpoint = next();
        break;
      case "--repo":
        opts.repo = next();
        break;
      case "--notes":
        opts.notes = next();
        break;
      case "--pub-date":
        opts.pubDate = next();
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const USAGE = `Usage:
  node scripts/package-release.mjs --check-version [--tag v<ver>] [--root <dir>]
  node scripts/package-release.mjs --kind hitchd --binary <path> [--shim <path>] --out-dir <dir> [--platform <os>] [--arch <arch>] [--version <ver>]
  node scripts/package-release.mjs --kind desktop --bundle-dir <dir> --out-dir <dir> [--platform <os>] [--arch <arch>] [--version <ver>] [--expected-bundles <csv>]
  node scripts/package-release.mjs --kind tauri-config [--platform <os>] [--version <ver>] [--sidecar] [--updater-pubkey <key>] [--updater-endpoint <url>] [--output <file>]
  node scripts/package-release.mjs --kind checksums --dir <dir> [--output <file>] [--version <ver>]
  node scripts/package-release.mjs --kind updater-manifest --dir <dir> --version <ver> [--repo <owner/repo>] [--tag v<ver>] [--notes <text>] [--output <file>]`;

export function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help || (!opts.checkVersion && !opts.kind)) {
    console.log(USAGE);
    return opts.help ? 0 : 2;
  }

  if (opts.checkVersion) {
    const res = checkVersions({ rootDir: opts.root, tag: opts.tag });
    console.log(
      `OK: version ${res.version} is consistent across ${res.files.length} manifests${
        res.tag ? ` and matches tag ${res.tag}` : ""
      }.`
    );
  }

  if (opts.kind === "hitchd") {
    const res = packageHitchd({
      rootDir: opts.root,
      binaryPath: opts.binary,
      shimBinary: opts.shim,
      platform: opts.platform,
      arch: opts.arch,
      outDir: opts.outDir,
      version: opts.version,
      licensePath: opts.license,
      guardPath: opts.guard,
    });
    console.log(`Packaged ${res.fileName} (${res.sha256})`);
    return 0;
  }

  if (opts.kind === "desktop") {
    const res = collectDesktopBundles({
      rootDir: opts.root,
      bundleDir: opts.bundleDir,
      platform: opts.platform,
      arch: opts.arch,
      outDir: opts.outDir,
      version: opts.version,
      expectedBundles: opts.expectedBundles,
    });
    for (const art of res.artifacts) {
      console.log(`Collected ${art.fileName} (${art.sha256})`);
    }
    return 0;
  }

  if (opts.kind === "tauri-config") {
    const overlay = buildTauriConfigOverlay({
      rootDir: opts.root,
      platform: opts.platform,
      version: opts.version,
      sidecar: opts.sidecar,
      updaterPubkey: opts.updaterPubkey,
      updaterEndpoints: opts.updaterEndpoint,
    });
    const json = `${JSON.stringify(overlay, null, 2)}\n`;
    if (opts.output) {
      const outPath = path.resolve(opts.output);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, json, "utf8");
      console.log(`Wrote ${outPath}`);
    } else {
      process.stdout.write(json);
    }
    return 0;
  }

  if (opts.kind === "updater-manifest") {
    const targetDir = opts.dir ?? opts.outDir;
    if (!targetDir) throw new Error("--dir is required for --kind updater-manifest");
    const res = generateUpdaterManifest({
      dir: targetDir,
      version: opts.version ?? checkVersions({ rootDir: opts.root }).version,
      repo: opts.repo,
      tag: opts.tag,
      notes: opts.notes,
      pubDate: opts.pubDate,
      outputPath: opts.output,
    });
    console.log(
      `Wrote ${res.manifestPath} (${Object.keys(res.manifest.platforms).length} updater platform(s))`
    );
    return 0;
  }

  if (opts.kind === "checksums") {
    const targetDir = opts.dir ?? opts.outDir;
    if (!targetDir) throw new Error("--dir is required for --kind checksums");
    const res = writeChecksums({
      dir: targetDir,
      outputPath: opts.output,
      expectedVersion: opts.version,
    });
    console.log(`Wrote ${res.manifestPath} (${res.entries.length} artifacts)`);
    return 0;
  }

  if (opts.kind) {
    throw new Error(
      `Unsupported --kind: ${opts.kind} (expected hitchd, desktop, tauri-config, or checksums)`
    );
  }

  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const code = main();
    if (code !== 0) process.exit(code);
  } catch (error) {
    console.error(`package-release error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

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
  /^(hitch|hitchd)-\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?-(windows|macos|linux)-(x64|arm64)\.(exe|msi|dmg|AppImage|deb|zip|tar\.gz)$/;
export const ARTIFACT_PARSE_RE =
  /^(hitch|hitchd)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)-(windows|macos|linux)-(x64|arm64)\.(exe|msi|dmg|AppImage|deb|zip|tar\.gz)$/;

const ALLOWED_EXTENSIONS = {
  hitch: {
    windows: ["exe", "msi"],
    macos: ["dmg"],
    linux: ["AppImage", "deb"],
  },
  hitchd: {
    windows: ["zip"],
    macos: ["tar.gz"],
    linux: ["tar.gz"],
  },
};

const EXT_CANONICAL = new Map([
  ["exe", "exe"],
  ["msi", "msi"],
  ["dmg", "dmg"],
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

export function packageHitchd({
  rootDir = DEFAULT_ROOT,
  binaryPath,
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
    fs.copyFileSync(resolvedBinary, path.join(stageDir, stagedBinName));
    if (normPlatform !== "windows") {
      try {
        fs.chmodSync(path.join(stageDir, stagedBinName), 0o755);
      } catch {
        // Ignore chmod errors when cross-staging on Windows.
      }
    }
    fs.copyFileSync(resolvedLicense, path.join(stageDir, "LICENSE"));
    fs.copyFileSync(resolvedGuard, path.join(stageDir, "hitchd-guard.ts"));

    if (ext === "zip") {
      createZipArchive(stageDir, stagedFiles, archivePath);
    } else {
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

function walkBundleFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      // Skip macOS .app bundles so we never inspect binaries inside an app bundle.
      if (entry.name.endsWith(".app")) continue;
      walkBundleFiles(fullPath, out);
    } else if (entry.isFile()) {
      out.push(fullPath);
    }
  }
  return out;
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

  const candidates = new Map();
  for (const filePath of walkBundleFiles(resolvedBundleDir)) {
    const ext = matchDesktopInstallerExt(filePath, normPlatform);
    if (!ext) continue;
    const list = candidates.get(ext) ?? [];
    list.push(filePath);
    candidates.set(ext, list);
  }

  if (candidates.size === 0) {
    throw new Error(
      `No desktop installers found for ${normPlatform} in ${resolvedBundleDir} (expected: ${ALLOWED_EXTENSIONS.hitch[normPlatform].join(", ")})`
    );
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
    fs.copyFileSync(sourcePath, destPath);
    const sha256 = sha256File(destPath);
    artifacts.push({ sourcePath, destPath, fileName, sha256 });
    checksumEntries.push({ fileName, sha256 });
  }

  const manifestPath = path.join(resolvedOutDir, "SHA256SUMS.txt");
  updateChecksumsFile(manifestPath, checksumEntries);

  return { artifacts, manifestPath };
}

function parseArgs(argv) {
  const opts = {
    checkVersion: false,
    kind: null,
    tag: null,
    root: DEFAULT_ROOT,
    binary: null,
    bundleDir: null,
    platform: process.platform,
    arch: process.arch,
    outDir: null,
    dir: null,
    output: null,
    version: null,
    license: null,
    guard: null,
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
      case "--bundle-dir":
        opts.bundleDir = next();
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
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

const USAGE = `Usage:
  node scripts/package-release.mjs --check-version [--tag v<ver>] [--root <dir>]
  node scripts/package-release.mjs --kind hitchd --binary <path> --out-dir <dir> [--platform <os>] [--arch <arch>] [--version <ver>]
  node scripts/package-release.mjs --kind desktop --bundle-dir <dir> --out-dir <dir> [--platform <os>] [--arch <arch>] [--version <ver>]
  node scripts/package-release.mjs --kind checksums --dir <dir> [--output <file>] [--version <ver>]`;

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
    });
    for (const art of res.artifacts) {
      console.log(`Collected ${art.fileName} (${art.sha256})`);
    }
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
    throw new Error(`Unsupported --kind: ${opts.kind} (expected hitchd, desktop, or checksums)`);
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

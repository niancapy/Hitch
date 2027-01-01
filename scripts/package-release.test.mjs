import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  DEFAULT_ROOT,
  DEFAULT_UPDATER_ENDPOINT,
  buildTauriConfigOverlay,
  checkVersions,
  collectDesktopBundles,
  formatArtifactName,
  generateUpdaterManifest,
  main,
  normalizeArch,
  normalizePlatform,
  packageHitchd,
  parseArtifactName,
  sha256File,
  toWindowsWixVersion,
  validateArtifactName,
  verifyChecksums,
  writeChecksums,
} from "./package-release.mjs";

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hitch-pkg-test-"));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFixtureRepo(root, versions = {}) {
  const v = {
    cargo: "2.0.0-alpha.1",
    rootPkg: "2.0.0-alpha.1",
    desktopPkg: "2.0.0-alpha.1",
    tauriCargo: "2.0.0-alpha.1",
    tauriConf: "2.0.0-alpha.1",
    webPkg: "2.0.0-alpha.1",
    ...versions,
  };

  const helper = "packages/desktop/src-tauri/cli/install-hitch";
  fs.mkdirSync(path.dirname(path.join(root, helper)), { recursive: true });
  fs.writeFileSync(path.join(root, helper), fs.readFileSync(path.join(DEFAULT_ROOT, helper), "utf8") + "\n# fixture\n", { mode: 0o644 });
  fs.mkdirSync(path.join(root, "packages/web"), { recursive: true });
  fs.mkdirSync(path.join(root, "runtime-assets/pi-extensions"), { recursive: true });

  fs.writeFileSync(
    path.join(root, "Cargo.toml"),
    `[workspace]\nmembers = []\n\n[workspace.package]\nversion = "${v.cargo}"\nedition = "2024"\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "package.json"),
    JSON.stringify({ name: "hitch", version: v.rootPkg }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "packages/desktop/package.json"),
    JSON.stringify({ name: "@hitch/desktop", version: v.desktopPkg }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "packages/web/package.json"),
    JSON.stringify({ name: "@hitch/web", version: v.webPkg }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "packages/desktop/src-tauri/Cargo.toml"),
    `[workspace]\n\n[package]\nname = "hitch-desktop"\nversion = "${v.tauriCargo}"\n`,
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "packages/desktop/src-tauri/tauri.conf.json"),
    JSON.stringify({ productName: "Hitch", version: v.tauriConf, identifier: "com.hitch.desktop" }, null, 2),
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "LICENSE"),
    "MIT + No Capture License (MITNC-1.1)\nSPDX-License-Identifier: LicenseRef-MITNC-1.1\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(root, "runtime-assets/pi-extensions/hitchd-guard.ts"),
    "export const guard = true;\n",
    "utf8"
  );
}

describe("platform and architecture normalization", () => {
  it("maps Node and Rust target identifiers to canonical platform and arch names", () => {
    assert.equal(normalizePlatform("win32"), "windows");
    assert.equal(normalizePlatform("Windows"), "windows");
    assert.equal(normalizePlatform("darwin"), "macos");
    assert.equal(normalizePlatform("macOS"), "macos");
    assert.equal(normalizePlatform("linux"), "linux");

    assert.equal(normalizeArch("x86_64"), "x64");
    assert.equal(normalizeArch("amd64"), "x64");
    assert.equal(normalizeArch("x64"), "x64");
    assert.equal(normalizeArch("aarch64"), "arm64");
    assert.equal(normalizeArch("arm64"), "arm64");
  });

  it("rejects unknown platforms and architectures", () => {
    assert.throws(() => normalizePlatform("freebsd"), /Unsupported platform/);
    assert.throws(() => normalizeArch("ia32"), /Unsupported architecture/);
  });
});

describe("artifact naming formatter and validator", () => {
  it("formats all canonical Hitch desktop and hitchd daemon artifact names", () => {
    assert.equal(
      formatArtifactName({ name: "hitch", version: "2.0.0-alpha.1", platform: "win32", arch: "x86_64", ext: ".exe" }),
      "hitch-2.0.0-alpha.1-windows-x64.exe"
    );
    assert.equal(
      formatArtifactName({ name: "hitch", version: "2.0.0", platform: "windows", arch: "aarch64", ext: "exe" }),
      "hitch-2.0.0-windows-arm64.exe"
    );
    assert.equal(
      formatArtifactName({ name: "hitch", version: "2.0.0", platform: "darwin", arch: "arm64", ext: "dmg" }),
      "hitch-2.0.0-macos-arm64.dmg"
    );
    assert.equal(
      formatArtifactName({ name: "hitch", version: "2.0.0", platform: "linux", arch: "x64", ext: "appimage" }),
      "hitch-2.0.0-linux-x64.AppImage"
    );
    assert.equal(
      formatArtifactName({ name: "hitch", version: "2.0.0", platform: "linux", arch: "aarch64", ext: "deb" }),
      "hitch-2.0.0-linux-arm64.deb"
    );
    assert.equal(
      formatArtifactName({ name: "hitchd", version: "2.0.0-rc.1", platform: "win32", arch: "x64", ext: "zip" }),
      "hitchd-2.0.0-rc.1-windows-x64.zip"
    );
    assert.equal(
      formatArtifactName({ name: "hitchd", version: "2.0.0", platform: "darwin", arch: "aarch64", ext: "tar.gz" }),
      "hitchd-2.0.0-macos-arm64.tar.gz"
    );
    assert.equal(
      formatArtifactName({ name: "hitchd", version: "2.0.0", platform: "linux", arch: "x86_64", ext: "tar.gz" }),
      "hitchd-2.0.0-linux-x64.tar.gz"
    );
  });

  it("accepts valid names and rejects wrong order, wrong platform/arch labels, or mismatched extensions", () => {
    const valid = [
      "hitch-2.0.0-alpha.1-windows-x64.exe",
      "hitch-2.0.0-windows-arm64.exe",
      "hitch-2.0.0-macos-arm64.dmg",
      "hitch-2.0.0-macos-x64.dmg",
      "hitch-2.0.0-linux-x64.AppImage",
      "hitch-2.0.0-linux-x64.deb",
      "hitch-2.0.0-linux-arm64.AppImage",
      "hitch-2.0.0-linux-arm64.deb",
      "hitchd-2.0.0-alpha.1-windows-x64.zip",
      "hitchd-2.0.0-windows-arm64.zip",
      "hitchd-2.0.0-macos-arm64.tar.gz",
      "hitchd-2.0.0-macos-x64.tar.gz",
      "hitchd-2.0.0-linux-x64.tar.gz",
      "hitchd-2.0.0-linux-arm64.tar.gz",
    ];
    for (const name of valid) {
      assert.equal(validateArtifactName(name), true, `expected valid: ${name}`);
      assert.ok(parseArtifactName(name), `expected parseable: ${name}`);
    }

    const invalid = [
      "Hitch_2.0.0_x64-setup.exe",
      "hitch-windows-x64-2.0.0.exe",
      "hitch-2.0.0-win32-x64.exe",
      "hitch-2.0.0-darwin-arm64.dmg",
      "hitch-2.0.0-linux-x86_64.AppImage",
      "hitch-2.0.0-linux-x64.appimage",
      "hitch-2.0.0-windows-x64.dmg",
      "hitch-2.0.0-windows-x64.msi",
      "hitchd-2.0.0-windows-x64.tar.gz",
      "hitchd-2.0.0-linux-x64.zip",
      "hitch-v2.0.0-windows-x64.exe",
      "other-2.0.0-linux-x64.tar.gz",
      "sub/hitch-2.0.0-linux-x64.deb",
    ];
    for (const name of invalid) {
      assert.equal(validateArtifactName(name), false, `expected invalid: ${name}`);
    }
  });
});

describe("version consistency check", () => {
  it("succeeds when all manifests and optional tag match", () => {
    withTempDir((root) => {
      writeFixtureRepo(root);
      const res = checkVersions({ rootDir: root, tag: "v2.0.0-alpha.1" });
      assert.equal(res.version, "2.0.0-alpha.1");
      assert.equal(res.tag, "v2.0.0-alpha.1");
      assert.equal(res.files.length, 6);
    });
  });

  it("detects version drift in any manifest or tag mismatch", () => {
    withTempDir((root) => {
      writeFixtureRepo(root, { tauriConf: "2.0.0-alpha.2" });
      assert.throws(() => checkVersions({ rootDir: root }), /Version drift detected/);
    });

    withTempDir((root) => {
      writeFixtureRepo(root);
      assert.throws(() => checkVersions({ rootDir: root, tag: "v2.0.0" }), /Tag mismatch/);
      assert.throws(() => checkVersions({ rootDir: root, tag: "2.0.0-alpha.1" }), /Tag mismatch/);
    });
  });
});

describe("hitchd packaging, desktop collection, and SHA256SUMS aggregation", () => {
  function supportsLinks(root) {
    if (process.platform !== "win32") return true;
    const link = path.join(root, "probe-link");
    try {
      fs.symlinkSync("LICENSE", link, "file");
      fs.unlinkSync(link);
      return true;
    } catch (error) {
      if (error.code !== "EPERM") throw error;
      return false;
    }
  }

  for (const platform of ["linux", "macos", "windows"]) {
    it(`ships a single daemon and a working CLI entry for ${platform}`, () => {
      withTempDir((root) => {
        writeFixtureRepo(root);
        const binaryPath = path.join(root, "daemon");
        fs.writeFileSync(binaryPath, '#!/bin/sh\nprintf "%s\\n" "${0##*/}" "$@"\nexit 23\n');
        const pack = () => packageHitchd({ rootDir: root, binaryPath, platform, arch: "x64", outDir: root });
        if (platform === "windows") fs.writeFileSync(path.join(root, "hitch.exe"), "MZ-shim");
        else if (!supportsLinks(root)) {
          assert.throws(pack, { code: "EPERM" });
          return;
        }
        const { archivePath } = pack();
        const dir = path.join(root, "with spaces");
        fs.mkdirSync(dir);
        if (platform === "windows") {
          if (process.platform === "win32") execFileSync("tar", ["-xf", archivePath, "-C", dir]);
          else execFileSync("unzip", ["-q", archivePath, "-d", dir]);
          assert.deepEqual(fs.readdirSync(dir).sort(), ["LICENSE", "hitch.exe", "hitchd-guard.ts", "hitchd.exe"]);
          assert.equal(fs.readFileSync(path.join(dir, "hitch.exe"), "utf8"), "MZ-shim");
          assert.deepEqual(fs.readFileSync(path.join(dir, "hitchd.exe")), fs.readFileSync(binaryPath));
        } else if (process.platform !== "win32") {
          execFileSync("tar", ["-xf", archivePath, "-C", dir]);
          assert.equal(fs.readlinkSync(path.join(dir, "hitch")), "hitchd");
          const helper = path.join(dir, "install-hitch");
          assert.equal(fs.statSync(helper).mode & 0o777, 0o755);
          assert.match(fs.readFileSync(helper, "utf8"), /# fixture/);
          const bin = path.join(dir, "bin");
          execFileSync(helper, [bin]);
          execFileSync("sh", [helper, bin]);
          assert.equal(fs.realpathSync(path.join(bin, "hitch")), fs.realpathSync(path.join(dir, "hitchd")));
          const result = spawnSync("hitch", ["--help", "two words"], { env: { ...process.env, PATH: bin }, encoding: "utf8" });
          assert.equal(result.status, 23);
          assert.equal(result.stdout, "hitch\n--help\ntwo words\n");
        }
      });
    });
  }

  it("rejects missing, duplicate and oversized Windows shims and accepts --shim", () => {
    withTempDir((root) => {
      writeFixtureRepo(root);
      const binaryPath = path.join(root, "hitchd.exe");
      const shim = path.join(root, "native shim.exe");
      fs.writeFileSync(binaryPath, "daemon bytes");
      const pack = (shimBinary) => packageHitchd({ rootDir: root, binaryPath, shimBinary, platform: "windows", outDir: root });
      assert.throws(() => pack(), /hitch\.exe.*not found/i);
      assert.throws(() => pack(binaryPath), /same file/i);
      fs.linkSync(binaryPath, shim);
      assert.throws(() => pack(shim), /same file/i);
      fs.unlinkSync(shim);
      fs.copyFileSync(binaryPath, shim);
      assert.throws(() => pack(shim), /smaller/i);
      fs.truncateSync(binaryPath, 16 * 1024 * 1024);
      fs.truncateSync(shim, 3 * 1024 * 1024);
      assert.throws(() => pack(shim), /too large/i);
      fs.writeFileSync(binaryPath, "daemon bytes");
      fs.writeFileSync(shim, "MZ");
      assert.equal(main(["--kind", "hitchd", "--root", root, "--platform", "windows", "--binary", binaryPath,
        "--shim", shim, "--out-dir", root]), 0);
    });
  });

  it("packages hitchd for windows (.zip) and linux (.tar.gz) with exact SHA-256", () => {
    withTempDir((root) => {
      writeFixtureRepo(root);
      const binDir = path.join(root, "bin");
      const outDir = path.join(root, "out");
      fs.mkdirSync(binDir, { recursive: true });
      const winBin = path.join(binDir, "hitchd.exe");
      const linuxBin = path.join(binDir, "hitchd");
      fs.writeFileSync(path.join(binDir, "hitch.exe"), "MZ-shim");
      fs.writeFileSync(winBin, "fake-windows-binary", "utf8");
      fs.writeFileSync(linuxBin, "fake-linux-binary", "utf8");

      const winPkg = packageHitchd({
        rootDir: root,
        binaryPath: winBin,
        platform: "win32",
        arch: "x86_64",
        outDir,
      });
      assert.equal(winPkg.fileName, "hitchd-2.0.0-alpha.1-windows-x64.zip");
      assert.ok(fs.existsSync(winPkg.archivePath));

      const expectedWinHash = createHash("sha256").update(fs.readFileSync(winPkg.archivePath)).digest("hex");
      assert.equal(winPkg.sha256, expectedWinHash);
      const packLinux = () => packageHitchd({
        rootDir: root,
        binaryPath: linuxBin,
        platform: "linux",
        arch: "aarch64",
        outDir,
      });
      if (!supportsLinks(root)) {
        assert.throws(packLinux, { code: "EPERM" });
        assert.equal(verifyChecksums(winPkg.manifestPath).verified.length, 1);
        return;
      }
      const linuxPkg = packLinux();
      assert.equal(linuxPkg.fileName, "hitchd-2.0.0-alpha.1-linux-arm64.tar.gz");
      assert.ok(fs.existsSync(linuxPkg.archivePath));

      const expectedLinuxHash = createHash("sha256").update(fs.readFileSync(linuxPkg.archivePath)).digest("hex");
      assert.equal(linuxPkg.sha256, expectedLinuxHash);

      const verified = verifyChecksums(path.join(outDir, "SHA256SUMS.txt"));
      assert.equal(verified.ok, true);
      assert.equal(verified.verified.length, 2);

      // Verify archive contents for tar.gz via tar -tzf
      const tarList = execFileSync("tar", ["-tzf", linuxPkg.archivePath], { encoding: "utf8" })
        .trim()
        .split(/\r?\n/)
        .map((s) => s.replace(/^\.\//, ""))
        .sort();
      assert.deepEqual(tarList, ["LICENSE", "hitch", "hitchd", "hitchd-guard.ts", "install-hitch"]);
    });
  });

  it("collects and renames Tauri desktop bundles and rejects stray files in checksums mode", () => {
    withTempDir((root) => {
      writeFixtureRepo(root);
      const bundleDir = path.join(root, "bundle");
      const outDir = path.join(root, "release");
      fs.mkdirSync(path.join(bundleDir, "nsis"), { recursive: true });

      fs.writeFileSync(path.join(bundleDir, "nsis", "Hitch_2.0.0-alpha.1_x64-setup.exe"), "nsis-bytes", "utf8");
      fs.writeFileSync(path.join(bundleDir, "nsis", "Hitch_2.0.0-alpha.1_x64-setup.exe.sig"), "ignored-sig", "utf8");

      const collected = collectDesktopBundles({
        rootDir: root,
        bundleDir,
        platform: "windows",
        arch: "x64",
        outDir,
      });
      assert.deepEqual(
        collected.artifacts.map((a) => a.fileName),
        ["hitch-2.0.0-alpha.1-windows-x64.exe"]
      );

      // Recompute checksums cleanly
      const agg = writeChecksums({ dir: outDir, expectedVersion: "2.0.0-alpha.1" });
      assert.equal(agg.entries.length, 1);
      const manifestText = fs.readFileSync(agg.manifestPath, "utf8");
      assert.equal(
        manifestText,
        `${sha256File(path.join(outDir, "hitch-2.0.0-alpha.1-windows-x64.exe"))}  hitch-2.0.0-alpha.1-windows-x64.exe\n`
      );
      assert.equal(verifyChecksums(agg.manifestPath).ok, true);

      // Stray non-compliant file must be rejected by --kind checksums
      fs.writeFileSync(path.join(outDir, "Hitch_2.0.0-alpha.1_x64-setup.exe"), "stray", "utf8");
      assert.throws(
        () => writeChecksums({ dir: outDir, expectedVersion: "2.0.0-alpha.1" }),
        /Rejected non-compliant release artifact/
      );
    });
  });

  it("publishes signed macOS app archives for both updater targets alongside the DMGs", () => {
    withTempDir((dir) => {
      const bundleDir = path.join(dir, "bundle");
      const outDir = path.join(dir, "release");
      const version = "2.0.0-alpha.1";
      fs.mkdirSync(path.join(bundleDir, "dmg"), { recursive: true });
      fs.mkdirSync(path.join(bundleDir, "macos"));
      fs.writeFileSync(path.join(bundleDir, "dmg", "Hitch.dmg"), "installer");
      const archive = path.join(bundleDir, "macos", "Hitch.app.tar.gz");
      fs.writeFileSync(archive, "update");
      const options = { bundleDir, outDir, platform: "macos", version, expectedBundles: "app,dmg" };
      assert.throws(() => collectDesktopBundles({ ...options, arch: "arm64" }), /missing.*signature/i);
      for (const arch of ["arm64", "x64"]) {
        fs.writeFileSync(`${archive}.sig`, `sig-${arch}`);
        collectDesktopBundles({ ...options, arch });
      }
      const { manifest } = generateUpdaterManifest({ dir: outDir, version });
      for (const [key, arch] of [["darwin-aarch64", "arm64"], ["darwin-x86_64", "x64"]]) {
        assert.deepEqual(manifest.platforms[key], {
          signature: `sig-${arch}`,
          url: `https://github.com/niancapy/Hitch/releases/download/v${version}/hitch-${version}-macos-${arch}.app.tar.gz`,
        });
      }
      assert.equal(writeChecksums({ dir: outDir, expectedVersion: version }).entries.length, 4);
      fs.unlinkSync(path.join(outDir, `hitch-${version}-macos-x64.app.tar.gz`));
      assert.throws(
        () => writeChecksums({ dir: outDir, expectedVersion: version }),
        /macos-x64\.app\.tar\.gz\.sig/
      );
    });
  });

  it("collects macOS .dmg (ignoring .app and rw.* temp images) and Linux .AppImage/.deb, rejecting duplicates", () => {
    withTempDir((root) => {
      writeFixtureRepo(root);
      const macBundle = path.join(root, "mac-bundle");
      const macOut = path.join(root, "mac-out");
      fs.mkdirSync(path.join(macBundle, "dmg"), { recursive: true });
      fs.mkdirSync(path.join(macBundle, "macos", "Hitch.app", "Contents"), { recursive: true });
      fs.writeFileSync(path.join(macBundle, "dmg", "Hitch_2.0.0-alpha.1_aarch64.dmg"), "dmg-bytes", "utf8");
      fs.writeFileSync(path.join(macBundle, "dmg", "rw.1234.Hitch.dmg"), "temp-dmg", "utf8");
      fs.writeFileSync(path.join(macBundle, "macos", "Hitch.app", "Contents", "fake.dmg"), "nested", "utf8");

      const macCollected = collectDesktopBundles({
        rootDir: root,
        bundleDir: macBundle,
        platform: "darwin",
        arch: "aarch64",
        outDir: macOut,
      });
      assert.deepEqual(
        macCollected.artifacts.map((a) => a.fileName),
        ["hitch-2.0.0-alpha.1-macos-arm64.dmg"]
      );

      const linuxBundle = path.join(root, "linux-bundle");
      const linuxOut = path.join(root, "linux-out");
      fs.mkdirSync(path.join(linuxBundle, "appimage"), { recursive: true });
      fs.mkdirSync(path.join(linuxBundle, "deb"), { recursive: true });
      fs.writeFileSync(path.join(linuxBundle, "appimage", "Hitch_2.0.0-alpha.1_amd64.AppImage"), "ai", "utf8");
      fs.writeFileSync(path.join(linuxBundle, "deb", "Hitch_2.0.0-alpha.1_amd64.deb"), "deb", "utf8");

      const linuxCollected = collectDesktopBundles({
        rootDir: root,
        bundleDir: linuxBundle,
        platform: "linux",
        arch: "x86_64",
        outDir: linuxOut,
      });
      assert.deepEqual(
        linuxCollected.artifacts.map((a) => a.fileName),
        [
          "hitch-2.0.0-alpha.1-linux-x64.AppImage",
          "hitch-2.0.0-alpha.1-linux-x64.deb",
        ]
      );

      // Duplicate installer of the same extension must fail loudly
      fs.writeFileSync(path.join(linuxBundle, "deb", "Hitch_old_amd64.deb"), "old-deb", "utf8");
      assert.throws(
        () =>
          collectDesktopBundles({
            rootDir: root,
            bundleDir: linuxBundle,
            platform: "linux",
            arch: "x64",
            outDir: linuxOut,
          }),
        /Ambiguous desktop installers/
      );
    });
  });

  it("ignores nested AppImage helper tools under bundle/appimage/tools/ (P0-3)", () => {
    withTempDir((root) => {
      writeFixtureRepo(root);
      const linuxBundle = path.join(root, "linux-bundle");
      const linuxOut = path.join(root, "linux-out");
      fs.mkdirSync(path.join(linuxBundle, "appimage", "tools"), { recursive: true });
      fs.mkdirSync(path.join(linuxBundle, "appimage", "Hitch.AppDir"), { recursive: true });
      fs.mkdirSync(path.join(linuxBundle, "deb"), { recursive: true });

      fs.writeFileSync(
        path.join(linuxBundle, "appimage", "Hitch_2.0.0-alpha.1_amd64.AppImage"),
        "real-appimage-bytes",
        "utf8"
      );
      fs.writeFileSync(
        path.join(linuxBundle, "appimage", "tools", "linuxdeploy-07333c6-x86_64.AppImage"),
        "helper-linuxdeploy",
        "utf8"
      );
      fs.writeFileSync(
        path.join(linuxBundle, "appimage", "tools", "linuxdeploy-plugin-appimage.AppImage"),
        "helper-plugin",
        "utf8"
      );
      fs.writeFileSync(
        path.join(linuxBundle, "appimage", "Hitch.AppDir", "nested.AppImage"),
        "nested-appdir-file",
        "utf8"
      );
      fs.writeFileSync(
        path.join(linuxBundle, "deb", "Hitch_2.0.0-alpha.1_amd64.deb"),
        "real-deb-bytes",
        "utf8"
      );

      const collected = collectDesktopBundles({
        rootDir: root,
        bundleDir: linuxBundle,
        platform: "linux",
        arch: "x64",
        outDir: linuxOut,
        expectedBundles: "appimage,deb",
      });
      assert.deepEqual(
        collected.artifacts.map((a) => a.fileName),
        [
          "hitch-2.0.0-alpha.1-linux-x64.AppImage",
          "hitch-2.0.0-alpha.1-linux-x64.deb",
        ]
      );
      assert.equal(
        fs.readFileSync(path.join(linuxOut, "hitch-2.0.0-alpha.1-linux-x64.AppImage"), "utf8"),
        "real-appimage-bytes"
      );
    });
  });

  it("enforces --expected-bundles completeness and rejects missing or mismatched formats (P1-1)", () => {
    withTempDir((root) => {
      writeFixtureRepo(root);
      const winBundle = path.join(root, "win-bundle");
      const winOut = path.join(root, "win-out");
      fs.mkdirSync(path.join(winBundle, "nsis"), { recursive: true });

      assert.throws(
        () =>
          collectDesktopBundles({
            rootDir: root,
            bundleDir: winBundle,
            platform: "windows",
            arch: "x64",
            outDir: winOut,
            expectedBundles: "nsis",
          }),
        /Missing expected desktop bundle/
      );

      assert.throws(
        () =>
          collectDesktopBundles({
            rootDir: root,
            bundleDir: winBundle,
            platform: "windows",
            arch: "x64",
            outDir: winOut,
            expectedBundles: "msi",
          }),
        /Unsupported expected bundle/
      );

      assert.throws(
        () =>
          collectDesktopBundles({
            rootDir: root,
            bundleDir: winBundle,
            platform: "windows",
            arch: "x64",
            outDir: winOut,
            expectedBundles: "dmg",
          }),
        /Unsupported expected bundle/
      );

      // Once the .exe is present, nsis succeeds.
      fs.writeFileSync(
        path.join(winBundle, "nsis", "Hitch_2.0.0-alpha.1_x64-setup.exe"),
        "nsis-only",
        "utf8"
      );
      const ok = collectDesktopBundles({
        rootDir: root,
        bundleDir: winBundle,
        platform: "windows",
        arch: "x64",
        outDir: winOut,
        expectedBundles: "nsis",
      });
      assert.deepEqual(
        ok.artifacts.map((a) => a.fileName),
        ["hitch-2.0.0-alpha.1-windows-x64.exe"]
      );
    });
  });
});

describe("Windows WiX version mapping and Tauri config overlay (P0-1 / P0-2 / P1-1)", () => {
  it("maps prerelease channels into disjoint monotonic ranges and stable to .65535", () => {
    assert.equal(toWindowsWixVersion("2.0.0-dev.0"), "2.0.0.0");
    assert.equal(toWindowsWixVersion("2.0.0-dev.1"), "2.0.0.1");
    assert.equal(toWindowsWixVersion("2.0.0-dev.2999"), "2.0.0.2999");

    assert.equal(toWindowsWixVersion("2.0.0-nightly.0"), "2.0.0.3000");
    assert.equal(toWindowsWixVersion("2.0.0-nightly.1"), "2.0.0.3001");
    assert.equal(toWindowsWixVersion("2.0.0-nightly.2999"), "2.0.0.5999");

    assert.equal(toWindowsWixVersion("2.0.0-canary.0"), "2.0.0.6000");
    assert.equal(toWindowsWixVersion("2.0.0-canary.1"), "2.0.0.6001");
    assert.equal(toWindowsWixVersion("2.0.0-canary.2999"), "2.0.0.8999");

    assert.equal(toWindowsWixVersion("2.0.0-alpha.0"), "2.0.0.10000");
    assert.equal(toWindowsWixVersion("2.0.0-alpha.1"), "2.0.0.10001");
    assert.equal(toWindowsWixVersion("2.0.0-ALPHA.2"), "2.0.0.10002");
    assert.equal(toWindowsWixVersion("2.0.0-alpha.9999"), "2.0.0.19999");

    assert.equal(toWindowsWixVersion("2.0.0-beta.0"), "2.0.0.20000");
    assert.equal(toWindowsWixVersion("2.0.0-beta.1"), "2.0.0.20001");
    assert.equal(toWindowsWixVersion("2.0.0-Beta.2"), "2.0.0.20002");
    assert.equal(toWindowsWixVersion("2.0.0-beta.9999"), "2.0.0.29999");

    assert.equal(toWindowsWixVersion("2.0.0-rc.0"), "2.0.0.30000");
    assert.equal(toWindowsWixVersion("2.0.0-rc.1"), "2.0.0.30001");
    assert.equal(toWindowsWixVersion("2.0.0-RC.2"), "2.0.0.30002");
    assert.equal(toWindowsWixVersion("2.0.0-rc.9999"), "2.0.0.39999");

    assert.equal(toWindowsWixVersion("2.0.0"), "2.0.0.65535");
    assert.equal(toWindowsWixVersion("1.2.3"), "1.2.3.65535");
    assert.equal(toWindowsWixVersion("255.255.65535"), "255.255.65535.65535");
  });

  it("enforces strict cross-channel monotonicity and zero collisions from dev through stable", () => {
    const orderedSemvers = [
      "2.0.0-dev.0",
      "2.0.0-dev.1",
      "2.0.0-dev.2999",
      "2.0.0-nightly.0",
      "2.0.0-nightly.1",
      "2.0.0-nightly.2999",
      "2.0.0-canary.0",
      "2.0.0-canary.1",
      "2.0.0-canary.2999",
      "2.0.0-alpha.1",
      "2.0.0-alpha.2",
      "2.0.0-beta.1",
      "2.0.0-beta.2",
      "2.0.0-rc.1",
      "2.0.0-rc.2",
      "2.0.0",
    ];
    const mapped = orderedSemvers.map((v) => toWindowsWixVersion(v));
    assert.equal(new Set(mapped).size, orderedSemvers.length, "all channels must map without collisions");

    const parsed = mapped.map((wix) => {
      const parts = wix.split(".").map(Number);
      assert.equal(parts.length, 4, `expected 4-part WiX version, got ${wix}`);
      assert.ok(parts[0] >= 0 && parts[0] <= 255);
      assert.ok(parts[1] >= 0 && parts[1] <= 255);
      assert.ok(parts[2] >= 0 && parts[2] <= 65535);
      assert.ok(parts[3] >= 0 && parts[3] <= 65535);
      return parts;
    });

    for (let i = 1; i < parsed.length; i++) {
      assert.ok(
        parsed[i - 1][3] < parsed[i][3],
        `expected ${orderedSemvers[i - 1]} (${mapped[i - 1]}) < ${orderedSemvers[i]} (${mapped[i]})`
      );
    }
  });

  it("rejects invalid SemVer, unknown channels, missing/leading-zero numbers, or out-of-range WiX components", () => {
    for (const bad of [
      "",
      "v2.0.0",
      "2.0",
      "not-a-version",
      "02.0.0",
      "2.00.0",
      "2.0.00",
      "256.0.0",
      "2.256.0",
      "2.0.65536",
      "2.0.0-nightly",
      "2.0.0-alpha1",
      "2.0.0-alpha.beta",
      "2.0.0-alpha.01",
      "2.0.0-rc.00",
      "2.0.0-alpha.1.2",
      "2.0.0-foo.1",
      "2.0.0-preview.1",
      "2.0.0-dev.3000",
      "2.0.0-nightly.3000",
      "2.0.0-canary.3000",
      "2.0.0-alpha.10000",
      "2.0.0-beta.10000",
      "2.0.0-rc.10000",
      "2.0.0-alpha.65536",
      "2.0.0-rc.99999",
    ]) {
      assert.throws(() => toWindowsWixVersion(bad), Error, `expected rejection for: ${bad}`);
    }
  });

  it("generates dynamic Tauri config overlay JSON with sidecar for Windows and Linux", () => {
    const winPrereleaseOverlay = buildTauriConfigOverlay({
      platform: "windows",
      version: "2.0.0-alpha.1",
      sidecar: true,
    });
    assert.deepEqual(winPrereleaseOverlay, {
      bundle: {
        externalBin: ["binaries/hitchd", "binaries/hitch"],
      },
    });

    const winStableOverlay = buildTauriConfigOverlay({
      platform: "windows",
      version: "2.0.0",
      sidecar: true,
    });
    assert.deepEqual(winStableOverlay, {
      bundle: {
        externalBin: ["binaries/hitchd", "binaries/hitch"],
      },
    });

    const mac = buildTauriConfigOverlay({ platform: "macos", version: "2.0.0", sidecar: true });
    assert.deepEqual(mac.bundle, {
      externalBin: ["binaries/hitchd"],
      resources: { "cli/install-hitch": "install-hitch" },
    });
    const linuxOverlay = buildTauriConfigOverlay({
      platform: "linux",
      version: "2.0.0-alpha.1",
      sidecar: true,
    });
    assert.deepEqual(linuxOverlay, {
      bundle: {
        resources: { "cli/install-hitch": "install-hitch" },
        externalBin: ["binaries/hitchd"],
      },
    });

    withTempDir((dir) => {
      const prePath = path.join(dir, "tauri-overlay-pre.json");
      const preCode = main([
        "--kind",
        "tauri-config",
        "--platform",
        "windows",
        "--version",
        "2.0.0-alpha.1",
        "--sidecar",
        "--output",
        prePath,
      ]);
      assert.equal(preCode, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(prePath, "utf8")), winPrereleaseOverlay);

      const stablePath = path.join(dir, "tauri-overlay-stable.json");
      const stableCode = main([
        "--kind",
        "tauri-config",
        "--platform",
        "windows",
        "--version",
        "2.0.0",
        "--sidecar",
        "--updater-pubkey",
        "",
        "--output",
        stablePath,
      ]);
      assert.equal(stableCode, 0);
      assert.deepEqual(JSON.parse(fs.readFileSync(stablePath, "utf8")), winStableOverlay);
    });
  });

  it("configures Alma-style single Windows NSIS installer with brand bitmaps and overwrite upgrade hooks", () => {
    const tauriDir = path.join(DEFAULT_ROOT, "packages", "desktop", "src-tauri");
    const conf = JSON.parse(fs.readFileSync(path.join(tauriDir, "tauri.conf.json"), "utf8"));
    assert.ok(conf.bundle.targets.includes("nsis"), "tauri.conf.json must target nsis");
    assert.ok(!conf.bundle.targets.includes("msi"), "tauri.conf.json must not include redundant msi");

    const nsis = conf.bundle.windows?.nsis;
    assert.ok(nsis, "bundle.windows.nsis must be configured");
    assert.equal(nsis.installMode, "currentUser");
    assert.equal(nsis.compression, "lzma");
    assert.equal(nsis.displayLanguageSelector, false);
    assert.deepEqual(nsis.languages, ["SimpChinese", "English"]);

    for (const key of ["installerIcon", "headerImage", "sidebarImage", "installerHooks"]) {
      assert.ok(typeof nsis[key] === "string" && nsis[key].length > 0, `nsis.${key} must be set`);
      const resolved = path.resolve(tauriDir, nsis[key]);
      assert.ok(fs.existsSync(resolved), `nsis.${key} file must exist at ${resolved}`);
    }

    const hooksText = fs.readFileSync(path.resolve(tauriDir, nsis.installerHooks), "utf8");
    assert.match(hooksText, /!macro NSIS_HOOK_PREINSTALL/);
    assert.match(hooksText, /!macro NSIS_HOOK_PREUNINSTALL/);
    assert.match(hooksText, /CheckIfAppIsRunning "\$INSTDIR\\\$\{MAINBINARYNAME\}\.exe"/);
    assert.match(hooksText, /CheckIfAppIsRunning "\$INSTDIR\\hitchd\.exe"/);
    assert.ok(
      hooksText.indexOf('CheckIfAppIsRunning "$INSTDIR\\${MAINBINARYNAME}.exe"') <
        hooksText.indexOf('CheckIfAppIsRunning "$INSTDIR\\hitchd.exe"'),
      "NSIS hooks must stop the desktop host before checking standalone hitchd.exe"
    );

    const releaseYaml = fs.readFileSync(
      path.join(DEFAULT_ROOT, ".github/workflows/release.yml"),
      "utf8"
    );
    assert.match(releaseYaml, /^\s+bundles:\s*nsis\s*$/m, "release.yml Windows job must bundle nsis only");
    assert.doesNotMatch(releaseYaml, /bundles:\s*nsis,msi/, "release.yml must not bundle msi");
  });

  it("generates Tauri updater overlay, collects companion .sig files, and builds latest.json", () => {
    const signedOverlay = buildTauriConfigOverlay({
      platform: "windows",
      version: "2.0.0-alpha.1",
      sidecar: true,
      updaterPubkey: "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk=",
    });
    assert.deepEqual(signedOverlay, {
      bundle: {
        externalBin: ["binaries/hitchd", "binaries/hitch"],
        createUpdaterArtifacts: true,
      },
      plugins: {
        updater: {
          pubkey: "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk=",
          endpoints: [DEFAULT_UPDATER_ENDPOINT],
          windows: {
            installMode: "passive",
          },
        },
      },
    });

    withTempDir((root) => {
      writeFixtureRepo(root);
      const bundleDir = path.join(root, "bundle");
      const outDir = path.join(root, "release");
      fs.mkdirSync(path.join(bundleDir, "nsis"), { recursive: true });
      fs.writeFileSync(
        path.join(bundleDir, "nsis", "Hitch_2.0.0-alpha.1_x64-setup.exe"),
        "signed-nsis-bytes",
        "utf8"
      );
      fs.writeFileSync(
        path.join(bundleDir, "nsis", "Hitch_2.0.0-alpha.1_x64-setup.exe.sig"),
        "FAKE_SIGNATURE_PAYLOAD\n",
        "utf8"
      );

      const collected = collectDesktopBundles({
        rootDir: root,
        bundleDir,
        platform: "windows",
        arch: "x64",
        outDir,
        expectedBundles: "nsis",
      });
      assert.equal(collected.artifacts.length, 1);
      assert.equal(
        collected.artifacts[0].sigPath,
        path.join(outDir, "hitch-2.0.0-alpha.1-windows-x64.exe.sig")
      );
      assert.ok(fs.existsSync(collected.artifacts[0].sigPath));

      const { manifestPath, manifest } = generateUpdaterManifest({
        dir: outDir,
        version: "2.0.0-alpha.1",
        repo: "niancapy/Hitch",
        tag: "v2.0.0-alpha.1",
        notes: "Release 2.0.0-alpha.1",
        pubDate: "2026-12-28T10:00:00Z",
      });
      assert.equal(manifestPath, path.join(outDir, "latest.json"));
      assert.deepEqual(manifest, {
        version: "2.0.0-alpha.1",
        notes: "Release 2.0.0-alpha.1",
        pub_date: "2026-12-28T10:00:00Z",
        platforms: {
          "windows-x86_64": {
            signature: "FAKE_SIGNATURE_PAYLOAD",
            url: "https://github.com/niancapy/Hitch/releases/download/v2.0.0-alpha.1/hitch-2.0.0-alpha.1-windows-x64.exe",
          },
        },
      });

      // writeChecksums must allow valid companion .sig and latest.json while hashing binaries.
      const sums = writeChecksums({ dir: outDir, expectedVersion: "2.0.0-alpha.1" });
      assert.deepEqual(
        sums.entries.map((e) => e.fileName),
        ["hitch-2.0.0-alpha.1-windows-x64.exe"]
      );
    });
  });
});

function extractWorkflowStep(yamlText, stepName) {
  const escaped = stepName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = yamlText.match(
    new RegExp(`([ \\t]*)- name: ${escaped}\\r?\\n([\\s\\S]*?)(?=\\r?\\n\\1- name:|\\r?\\n[a-zA-Z0-9_-]+:|$)`)
  );
  return match ? match[0] : null;
}

describe("GitHub Actions workflow quoting and shell regression guards (P1-2)", () => {
  it("keeps release arguments safe under Bash 3.2 nounset with zero secrets and stable tags", () => {
    const yaml = fs.readFileSync(path.join(DEFAULT_ROOT, ".github/workflows/release.yml"), "utf8");
    assert.equal(yaml.match(/"\$\{\w+\[@\]\}"/)?.[0], undefined);
    assert.ok(yaml.includes("vars.TAURI_UPDATER_PUBKEY != '' && secrets.TAURI_SIGNING_PRIVATE_KEY != ''"));
    assert.ok(yaml.includes("needs.preflight.outputs.updater == 'true' && 'app,dmg' || 'dmg'"));
    const overlay = extractWorkflowStep(yaml, "Generate Tauri release config overlay");
    assert.ok(overlay.includes('--updater-pubkey "${TAURI_UPDATER_PUBKEY:-}"'));
    const publish = extractWorkflowStep(yaml, "Publish GitHub Release");
    assert.match(publish, /if: github\.ref_type == 'tag' && needs\.preflight\.outputs\.dry_run == 'false'/);
    assert.ok(publish.includes('set -- --prerelease'));
    assert.ok(publish.includes('"$@"'));
  });

  it("stages both native Windows binaries for the desktop bundle", () => {
    const yaml = fs.readFileSync(path.join(DEFAULT_ROOT, ".github/workflows/release.yml"), "utf8");
    const step = extractWorkflowStep(yaml, "Stage hitchd sidecar binary (Windows)");
    assert.ok(step.includes("'hitchd.exe'"));
    assert.ok(step.includes("'hitch.exe'"));
    assert.ok(step.includes('hitch-${{ matrix.target }}.exe'));
  });

  it("pins release.yml Build Tauri v2 desktop installers to shell: bash with quoted arguments", () => {
    const releaseYaml = fs.readFileSync(
      path.join(DEFAULT_ROOT, ".github/workflows/release.yml"),
      "utf8"
    );
    const step = extractWorkflowStep(releaseYaml, "Build Tauri v2 desktop installers");
    assert.ok(step, "expected Build Tauri v2 desktop installers step in release.yml");
    assert.match(step, /^\s+shell:\s*bash\s*$/m, "step must declare shell: bash");
    assert.ok(
      step.includes('--target "${{ matrix.target }}"'),
      'step must quote "${{ matrix.target }}"'
    );
    assert.ok(
      step.includes('--bundles "${{ matrix.bundles }}"'),
      'step must quote "${{ matrix.bundles }}"'
    );
    assert.ok(
      step.includes('--config "${{ runner.temp }}/tauri-release-overlay.json"'),
      'step must quote "${{ runner.temp }}/tauri-release-overlay.json"'
    );
  });

  it("pins ci.yml Windows Cargo clippy step to shell: bash so bare -- is preserved", () => {
    const ciYaml = fs.readFileSync(path.join(DEFAULT_ROOT, ".github/workflows/ci.yml"), "utf8");
    const step = extractWorkflowStep(ciYaml, "Cargo clippy desktop Tauri host");
    assert.ok(step, "expected Cargo clippy desktop Tauri host step in ci.yml");
    assert.match(step, /^\s+shell:\s*bash\s*$/m, "clippy step with -- must declare shell: bash");
  });

  it("runs cargo test --workspace --locked --no-fail-fast in both Linux and Windows CI jobs", () => {
    const ciYaml = fs.readFileSync(path.join(DEFAULT_ROOT, ".github/workflows/ci.yml"), "utf8");
    const linuxJob = ciYaml.match(/^  linux-kernel-and-web:\r?\n([\s\S]*?)(?=^  windows-desktop-and-packaging:)/m)?.[0];
    const winJob = ciYaml.match(/^  windows-desktop-and-packaging:\r?\n([\s\S]*)$/m)?.[0];
    assert.ok(linuxJob, "expected linux-kernel-and-web job in ci.yml");
    assert.ok(winJob, "expected windows-desktop-and-packaging job in ci.yml");

    const linuxTestStep = extractWorkflowStep(linuxJob, "Cargo test workspace");
    const winTestStep = extractWorkflowStep(winJob, "Cargo test workspace");
    assert.ok(linuxTestStep, "expected Cargo test workspace step in linux-kernel-and-web");
    assert.ok(winTestStep, "expected Cargo test workspace step in windows-desktop-and-packaging");
    assert.match(
      linuxTestStep,
      /^\s+run:\s*cargo test --workspace --locked --no-fail-fast\s*$/m,
      "Linux CI workspace tests must pass --no-fail-fast"
    );
    assert.match(
      winTestStep,
      /^\s+run:\s*cargo test --workspace --locked --no-fail-fast\s*$/m,
      "Windows CI workspace tests must pass --no-fail-fast"
    );
  });

  it("consolidates macOS hitchd and desktop targets onto single macos-15 runners and keeps fail-fast: false on both matrices", () => {
    const releaseYaml = fs.readFileSync(
      path.join(DEFAULT_ROOT, ".github/workflows/release.yml"),
      "utf8"
    );
    const buildHitchdBlock = releaseYaml.match(
      /^  build-hitchd:\r?\n([\s\S]*?)(?=^  build-desktop:)/m
    )?.[0];
    const buildDesktopBlock = releaseYaml.match(
      /^  build-desktop:\r?\n([\s\S]*?)(?=^  publish:)/m
    )?.[0];

    assert.ok(buildHitchdBlock, "expected build-hitchd job in release.yml");
    assert.ok(buildDesktopBlock, "expected build-desktop job in release.yml");

    // Both matrices must disable fail-fast so one platform queue/failure does not cancel others.
    assert.match(buildHitchdBlock, /^\s+fail-fast:\s*false\s*$/m);
    assert.match(buildDesktopBlock, /^\s+fail-fast:\s*false\s*$/m);

    // build-hitchd should only request a single macos-15 runner while installing & uploading both macOS arches.
    const hitchdMacosRunners = buildHitchdBlock.match(/^\s+-\s+os:\s*macos-15\s*$/gm) ?? [];
    assert.equal(
      hitchdMacosRunners.length,
      1,
      `expected 1 macos-15 matrix entry in build-hitchd, got ${hitchdMacosRunners.length}`
    );
    assert.ok(
      buildHitchdBlock.includes("rust_targets: aarch64-apple-darwin,x86_64-apple-darwin"),
      "consolidated macOS hitchd job must install both aarch64-apple-darwin and x86_64-apple-darwin targets"
    );
    assert.ok(
      buildHitchdBlock.includes("name: hitchd-macos-arm64"),
      "consolidated macOS hitchd job must upload hitchd-macos-arm64 artifact"
    );
    assert.ok(
      buildHitchdBlock.includes("name: hitchd-macos-x64"),
      "consolidated macOS hitchd job must upload hitchd-macos-x64 artifact"
    );

    // build-desktop must also request only 1 macos-15 runner while sequentially packaging & uploading both macOS arches.
    const desktopMacosRunners = buildDesktopBlock.match(/^\s+-\s+os:\s*macos-15\s*$/gm) ?? [];
    assert.equal(
      desktopMacosRunners.length,
      1,
      `expected 1 macos-15 matrix entry in build-desktop, got ${desktopMacosRunners.length}`
    );
    assert.ok(
      buildDesktopBlock.includes("rust_targets: aarch64-apple-darwin,x86_64-apple-darwin"),
      "consolidated macOS desktop job must install both aarch64-apple-darwin and x86_64-apple-darwin targets"
    );
    assert.ok(
      buildDesktopBlock.includes("name: hitchd-${{ matrix.platform }}-${{ matrix.arch }}"),
      "build-desktop must remain compatible with hitchd-{platform}-{arch} artifact downloads for non-macOS"
    );
    assert.ok(
      buildDesktopBlock.includes("name: hitchd-macos-arm64") &&
        buildDesktopBlock.includes("name: hitchd-macos-x64"),
      "consolidated macOS desktop job must download both hitchd-macos-arm64 and hitchd-macos-x64 sidecars"
    );
    assert.ok(
      buildDesktopBlock.includes("name: desktop-macos-arm64") &&
        buildDesktopBlock.includes("name: desktop-macos-x64"),
      "consolidated macOS desktop job must upload both desktop-macos-arm64 and desktop-macos-x64 artifacts"
    );
    const macDesktopStep = extractWorkflowStep(
      buildDesktopBlock,
      "Build and collect Tauri v2 desktop installers (macOS arm64 + x64)"
    );
    assert.ok(macDesktopStep, "expected consolidated macOS desktop build step in release.yml");
    assert.match(macDesktopStep, /^\s+shell:\s*bash\s*$/m, "macOS desktop step must declare shell: bash");
    assert.ok(
      macDesktopStep.includes('--target "$target"'),
      'macOS desktop step must quote "$target"'
    );
    assert.ok(
      macDesktopStep.includes('--bundles "${{ matrix.bundles }}"'),
      'macOS desktop step must quote "${{ matrix.bundles }}"'
    );
    assert.ok(
      macDesktopStep.includes('--config "${{ runner.temp }}/tauri-release-overlay.json"'),
      'macOS desktop step must quote "${{ runner.temp }}/tauri-release-overlay.json"'
    );
  });
});

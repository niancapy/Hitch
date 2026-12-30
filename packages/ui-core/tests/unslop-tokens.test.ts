import { describe, expect, it } from "vitest";

interface NodeFs {
  readFileSync: (path: string, encoding: "utf8") => string;
  readdirSync: (path: string) => string[];
}

interface NodePath {
  join: (...segments: string[]) => string;
  relative: (from: string, to: string) => string;
  resolve: (...segments: string[]) => string;
}

async function loadNodeModules(): Promise<{ fs: NodeFs; path: NodePath; repoRoot: string }> {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const fs = (await import(/* @vite-ignore */ fsMod)) as NodeFs;
  const path = (await import(/* @vite-ignore */ pathMod)) as NodePath;
  const baseDir = (import.meta as unknown as { dirname?: string }).dirname ?? ".";
  return { fs, path, repoRoot: path.resolve(baseDir, "../../..") };
}

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}\\s*\\{([\\s\\S]*?)^\\}`, "m");
  const match = re.exec(css);
  if (!match?.[1]) throw new Error(`Block not found for selector: ${selector}`);
  return match[1];
}

function parseTokens(block: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const key = m[1];
    const value = m[2];
    if (key && value) tokens.set(key, value.trim());
  }
  return tokens;
}

function relativeLuminance(hex: string): number {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Expected 6-digit hex color, got: ${hex}`);
  }
  const channels = [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * (channels[0] ?? 0) + 0.7152 * (channels[1] ?? 0) + 0.0722 * (channels[2] ?? 0);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const [bright, dark] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return (bright + 0.05) / (dark + 0.05);
}

const PURE_ROOT_TOKEN_BLOCK_RE = /^:root(?:\[data-theme="dark"\])?\s*\{/;

function scanNonRootViolations(css: string, label: string): { legacyHits: string[]; hardcodedHits: string[] } {
  const legacyHits: string[] = [];
  const hardcodedHits: string[] = [];
  const lines = stripComments(css).split("\n");
  let rootBraceDepth = 0;

  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    const opens = (line.match(/\{/g) ?? []).length;
    const closes = (line.match(/\}/g) ?? []).length;

    if (rootBraceDepth === 0 && PURE_ROOT_TOKEN_BLOCK_RE.test(trimmed)) {
      rootBraceDepth = Math.max(0, opens - closes);
      return;
    }
    if (rootBraceDepth > 0) {
      rootBraceDepth = Math.max(0, rootBraceDepth + opens - closes);
      return;
    }

    if (/var\(--(surface|selected|bar|text|success|shadow-lg)(?=[,\s)])/.test(line)) {
      legacyHits.push(`${label}:${idx + 1}: ${trimmed}`);
    }
    if (/(#[0-9a-fA-F]{3,8}\b|rgba?\()/.test(line)) {
      hardcodedHits.push(`${label}:${idx + 1}: ${trimmed}`);
    }
  });

  return { legacyHits, hardcodedHits };
}

async function loadStylesContext() {
  const { fs, path, repoRoot } = await loadNodeModules();
  const stylesPath = path.join(repoRoot, "packages/ui-core/src/styles.css");
  const componentsDir = path.join(repoRoot, "packages/ui-core/src/components");
  const terminalCss = path.join(repoRoot, "packages/ui-terminal/src/terminal.css");
  const webStyleCss = path.join(repoRoot, "packages/web/src/style.css");
  const webIndexHtml = path.join(repoRoot, "packages/web/index.html");

  const componentFiles = fs
    .readdirSync(componentsDir)
    .filter((f) => f.endsWith(".css"))
    .sort()
    .map((f) => path.join(componentsDir, f));

  const cssFiles = [stylesPath, ...componentFiles, terminalCss, webStyleCss];
  const stylesSource = stripComments(fs.readFileSync(stylesPath, "utf8"));
  const lightTokens = parseTokens(extractBlock(stylesSource, ":root"));
  const darkTokens = parseTokens(extractBlock(stylesSource, ':root[data-theme="dark"]'));

  return { fs, path, repoRoot, cssFiles, stylesSource, lightTokens, darkTokens, webIndexHtml };
}

describe("unslop design system static contract", () => {
  it("meets WCAG AA (>= 4.5:1) for --text-muted and --text-secondary across all solid surfaces in light and dark themes", async () => {
    const { lightTokens, darkTokens } = await loadStylesContext();
    const surfaceKeys = [
      "--bg-canvas",
      "--bg-surface",
      "--bg-popover",
      "--bg-elevated",
      "--bg-rail",
      "--bg-sidebar",
    ] as const;

    const lightMuted = lightTokens.get("--text-muted") ?? "";
    const lightSecondary = lightTokens.get("--text-secondary") ?? "";
    for (const key of surfaceKeys) {
      const bg = lightTokens.get(key) ?? "";
      expect(contrastRatio(lightMuted, bg), `light --text-muted on ${key}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(lightSecondary, bg), `light --text-secondary on ${key}`).toBeGreaterThanOrEqual(4.5);
    }

    const darkMuted = darkTokens.get("--text-muted") ?? "";
    const darkSecondary = darkTokens.get("--text-secondary") ?? "";
    for (const key of surfaceKeys) {
      const bg = darkTokens.get(key) ?? "";
      expect(contrastRatio(darkMuted, bg), `dark --text-muted on ${key}`).toBeGreaterThanOrEqual(4.5);
      expect(contrastRatio(darkSecondary, bg), `dark --text-secondary on ${key}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("has zero undefined CSS custom property references across stylesheets", async () => {
    const { fs, path, repoRoot, cssFiles } = await loadStylesContext();
    const defined = new Set<string>();
    const missing: string[] = [];

    for (const file of cssFiles) {
      const content = stripComments(fs.readFileSync(file, "utf8"));
      for (const m of content.matchAll(/(--[a-z0-9-]+)\s*:/gi)) {
        if (m[1]) defined.add(m[1]);
      }
    }

    for (const file of cssFiles) {
      const content = stripComments(fs.readFileSync(file, "utf8"));
      for (const m of content.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
        const varName = m[1];
        if (varName && !defined.has(varName)) {
          missing.push(`${path.relative(repoRoot, file)}: ${varName}`);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it("eliminates legacy variable usage and hardcoded colors outside pure :root token blocks", async () => {
    const { fs, path, repoRoot, cssFiles } = await loadStylesContext();
    const legacyHits: string[] = [];
    const hardcodedHits: string[] = [];

    for (const file of cssFiles) {
      const label = path.relative(repoRoot, file);
      const result = scanNonRootViolations(fs.readFileSync(file, "utf8"), label);
      legacyHits.push(...result.legacyHits);
      hardcodedHits.push(...result.hardcodedHits);
    }

    expect(legacyHits).toEqual([]);
    expect(hardcodedHits).toEqual([]);

    // Verify scanner catches dark-theme component overrides and does not leak after single-line :root blocks
    const darkOverrideScan = scanNonRootViolations(
      `:root[data-theme="dark"] .popover { background: #27292c; color: var(--text); }`,
      "synthetic-dark-override",
    );
    expect(darkOverrideScan.hardcodedHits).toHaveLength(1);
    expect(darkOverrideScan.legacyHits).toHaveLength(1);

    const singleLineRootScan = scanNonRootViolations(
      `:root { --ok: #ffffff; }\n.leaked { background: #111111; }`,
      "synthetic-single-line-root",
    );
    expect(singleLineRootScan.hardcodedHits).toHaveLength(1);
  });

  it("enforces single easing curve, zero transition: all, and preserves prefers-reduced-motion", async () => {
    const { fs, path, repoRoot, cssFiles, stylesSource, lightTokens } = await loadStylesContext();
    expect(lightTokens.get("--ease-standard")).toBe("cubic-bezier(0.22, 1, 0.36, 1)");
    expect(lightTokens.get("--ease-out-expo")).toBe("var(--ease-standard)");

    const fastMs = Number.parseInt(lightTokens.get("--duration-fast") ?? "", 10);
    const normalMs = Number.parseInt(lightTokens.get("--duration-normal") ?? "", 10);
    expect(fastMs).toBeGreaterThanOrEqual(120);
    expect(fastMs).toBeLessThanOrEqual(220);
    expect(normalMs).toBeGreaterThanOrEqual(120);
    expect(normalMs).toBeLessThanOrEqual(220);

    const transitionAllHits: string[] = [];
    for (const file of cssFiles) {
      const lines = stripComments(fs.readFileSync(file, "utf8")).split("\n");
      lines.forEach((line, idx) => {
        if (/transition\s*:.*\ball\b/.test(line)) {
          transitionAllHits.push(`${path.relative(repoRoot, file)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }

    expect(transitionAllHits).toEqual([]);
    expect(stylesSource).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it("enforces CJK typography rules and lang=zh-Hans", async () => {
    const { fs, path, repoRoot, cssFiles, stylesSource, webIndexHtml } = await loadStylesContext();
    const html = fs.readFileSync(webIndexHtml, "utf8");
    expect(html).toContain('<html lang="zh-Hans">');
    expect(stylesSource).toMatch(/line-break:\s*strict\s*;/);
    expect(stylesSource).toMatch(/text-wrap:\s*balance\s*;/);

    const uppercaseHits: string[] = [];
    for (const file of cssFiles) {
      const content = stripComments(fs.readFileSync(file, "utf8"));
      if (/text-transform\s*:\s*uppercase/.test(content)) {
        uppercaseHits.push(path.relative(repoRoot, file));
      }
    }
    expect(uppercaseHits).toEqual([]);
  });
});

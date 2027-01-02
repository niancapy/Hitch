import { cleanup, render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { HitchLogo, IconArrowLeft, IconArrowRight } from "../src/icons";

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

  const css = (name: string) => stripComments(fs.readFileSync(path.join(componentsDir, name + ".css"), "utf8"));
  return { fs, path, repoRoot, cssFiles, css, stylesSource, lightTokens, darkTokens, webIndexHtml };
}

describe("unslop design system static contract", () => {
  afterEach(cleanup);

  it("keeps chat prose and its secondary text readable on both palettes", async () => {
    const { lightTokens, darkTokens, stylesSource } = await loadStylesContext();
    expect(lightTokens.get("--chat-reading-width")).toBe("736px");
    expect(lightTokens.get("--chat-prose-size")).toBe("14.5px");
    expect(lightTokens.get("--chat-prose-line-height")).toBe("1.65");
    expect(extractBlock(stylesSource, ".timeline-stream")).toContain("max-width: var(--chat-reading-width)");
    const prose = extractBlock(stylesSource, ".markdown-body");
    expect(prose).toContain("font-size: var(--chat-prose-size)");
    expect(prose).toContain("line-height: var(--chat-prose-line-height)");
    for (const tokens of [lightTokens, darkTokens]) {
      for (const bg of ["user-bg", "code-bg", "inline-code-bg", "activity-hover", "activity-body-bg"]) {
        for (const fg of ["--text-primary", "--text-secondary", "--text-muted"]) {
          expect(contrastRatio(tokens.get(fg) ?? "", tokens.get("--chat-" + bg) ?? ""), bg).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("keeps the active code wrap button at WCAG AA contrast in both themes", async () => {
    const { stylesSource, lightTokens, darkTokens } = await loadStylesContext();
    const selector = '.btn.md-code-wrap.is-active, .btn.md-code-wrap[aria-pressed="true"]';
    const active = extractBlock(stylesSource.replace(/,\s*/g, ", "), selector);
    expect(active).toContain("color: var(--text-primary);");
    expect(active).toContain("background: var(--bg-active);");
    for (const tokens of [lightTokens, darkTokens]) {
      const ratio = contrastRatio(tokens.get("--text-primary") ?? "", tokens.get("--bg-active") ?? "");
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("adapts to pane width and bounds the scrolling dock independently of history", async () => {
    const { stylesSource } = await loadStylesContext();
    expect(extractBlock(stylesSource, ".session-pane")).toContain("container-type: inline-size");
    const narrow = extractBlock(stylesSource, "@container (max-width: 560px)");
    expect(narrow).toMatch(/\.outline-rail\s*\{[^}]*display:\s*none/);
    expect(narrow).toMatch(/\.history\s*\{[^}]*padding-inline:\s*12px/);
    const history = extractBlock(stylesSource, ".history");
    expect(history).toContain("overflow-y: auto");
    expect(history).toContain("mask-size: calc(100% - 12px)");
    expect(extractBlock(stylesSource, ".chat-viewport")).toContain("min-height: min(30%, 80px)");
    const dock = extractBlock(stylesSource, ".composer-dock");
    expect(dock).toContain("overflow-y: auto");
    expect(dock).toContain("padding-bottom: 4px");
    expect(dock).toContain("max-height: 62%");
    expect(extractBlock(stylesSource, ".composer-dock > *")).toContain("flex-shrink: 0");
    expect(extractBlock(stylesSource, ".session-grid.down .composer-dock")).toContain("max-height: 56%");
  });

  it("meets WCAG AA for text, status and accent colors on all six solid surfaces in both themes", async () => {
    const { lightTokens, darkTokens } = await loadStylesContext();
    const surfaceKeys = [
      "--bg-canvas",
      "--bg-surface",
      "--bg-popover",
      "--bg-elevated",
      "--bg-rail",
      "--bg-sidebar",
    ] as const;

    const foregrounds = [
      "--text-primary", "--text-secondary", "--text-muted",
      "--accent", "--accent-hover", "--status-success", "--status-warn", "--status-danger",
    ];
    for (const [theme, tokens] of Object.entries({ light: lightTokens, dark: darkTokens })) {
      for (const surface of surfaceKeys) {
        for (const fg of foregrounds) {
          const ratio = contrastRatio(tokens.get(fg) ?? "", tokens.get(surface) ?? "");
          expect(ratio, `${theme} ${fg} on ${surface}`).toBeGreaterThanOrEqual(4.5);
        }
      }
      for (const action of ["accent", "primary"]) {
        for (const bg of [`--${action}`, `--${action}-hover`]) {
          const ratio = contrastRatio(tokens.get(`--text-on-${action}`) ?? "", tokens.get(bg) ?? "");
          expect(ratio, `${theme} label on ${bg}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("reserves a single soft shadow for popovers and keeps the composer flat even on focus", async () => {
    const { lightTokens, darkTokens, stylesSource } = await loadStylesContext();
    for (const tokens of [lightTokens, darkTokens]) {
      expect(tokens.get("--shadow-sm")).toBe("none");
      expect(tokens.get("--shadow-md")).toBe("none");
    }
    expect(lightTokens.get("--shadow-popover")).toBe("0 8px 24px rgba(20, 22, 30, 0.09)");
    expect(darkTokens.get("--shadow-popover")).toBe("0 12px 28px rgba(0, 0, 0, 0.36)");
    for (const selector of [
      ".composer", ".composer:focus-within", ".composer.is-editing-queue", ".approval-bar", ".queue-tray", ".card", ".md-code-block",
    ]) {
      expect(extractBlock(stylesSource, selector), selector).not.toMatch(/box-shadow\s*:(?!\s*none;)/);
    }
  });

  it("renders hairline icons while respecting explicit stroke widths", () => {
    const { container, rerender } = render(createElement(IconArrowLeft));
    expect(container.querySelector("svg")?.style.strokeWidth).toBe("1.35");
    rerender(createElement(IconArrowRight, { strokeWidth: 2 }));
    expect(container.querySelector("svg")?.style.strokeWidth).toBe("2");
  });

  it("preserves the official Hitch H and independent cobalt bridge", async () => {
    const { lightTokens, darkTokens } = await loadStylesContext();
    const { container } = render(createElement(HitchLogo));
    const logo = container.querySelector("svg");
    expect(logo?.getAttribute("viewBox")).toBe("-32 -32 576 576");
    const paths = container.querySelectorAll("path");
    expect(Array.from(paths, path => path.getAttribute("d"))).toEqual([
      "M115 266V78a8 8 0 0 1 12-7l35 19q10 5 10 17v126l-48 26q-5 3-9 7ZM115 434V290q0-14 13-21l202-110v51l-158 86v109q0 12-10 17l-35 19a8 8 0 0 1-12-7ZM340 107q0-12 10-17l35-19a8 8 0 0 1 12 7v356a8 8 0 0 1-12 7l-35-19q-10-5-10-17Z",
      "M182 302l202-110q13-7 13-21v51q0 14-13 21L182 353Z",
    ]);
    expect(paths[0]?.getAttribute("fill")).toBe("currentColor");
    expect(paths[1]?.getAttribute("fill")).toBe("var(--brand-cobalt, var(--accent, #1E4FD6))");
    expect(lightTokens.get("--brand-cobalt")).toBe("#1e4fd6");
    expect(darkTokens.get("--brand-cobalt")).toBe("#3b6ef5");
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

it("keeps destructive session actions readable on both menus", async () => {
  const { lightTokens, darkTokens } = await loadStylesContext();
  for (const tokens of [lightTokens, darkTokens]) {
    expect(contrastRatio(tokens.get("--status-danger")!, tokens.get("--bg-popover")!)).toBeGreaterThanOrEqual(4.5);
  }
});

it("bounds workbench lists independently and keeps inspector and chat controls flat and readable", async () => {
  const { css, stylesSource, lightTokens, darkTokens } = await loadStylesContext();
  for (const name of ["context-inspector", "chat-pane-actions"]) {
    expect(stylesSource).toContain(`@import "./components/${name}.css"`);
    expect(css(name)).not.toMatch(/box-shadow\s*:(?!\s*none;)/);
  }
  for (const block of [
    extractBlock(css("orca-sidebar"), ".orca-section-scroll"),
    extractBlock(css("context-inspector"), ".context-inspector > .context-inspector-content"),
  ]) {
    expect(block).toContain("flex: 1;");
    expect(block).toContain("min-height: 0;");
    expect(block).toContain("overflow: auto;");
  }
  expect(extractBlock(css("context-inspector"), ".context-inspector-header")).toContain("height: 36px;");
  const sheet = extractBlock(css("context-inspector"), ".sheet.right > .context-inspector");
  expect(sheet).toContain("flex: 1;");
  expect(sheet).toContain("height: auto;");
  expect(extractBlock(css("context-inspector"), ".inspector-card")).toContain("overflow: hidden;");
  for (const theme of [lightTokens, darkTokens]) {
    for (const fg of ["--text-primary", "--text-secondary"]) {
      expect(contrastRatio(theme.get(fg)!, theme.get("--bg-active")!)).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it("keeps disabled chat controls and sidebar actions at full AA contrast in both themes", async () => {
  const { css, lightTokens, darkTokens } = await loadStylesContext();
  const chat = css("chat-pane-actions").replace(/,\s*/g, ", ");
  const selectors = [
    ".chat-pane-actions > button:disabled",
    ".chat-display-menu .hitch-context-menu-item:disabled",
    ".chat-display-menu .hitch-context-menu-item:disabled :is(.hitch-context-menu-icon, .hitch-context-menu-shortcut)",
  ];
  for (const block of [
    extractBlock(chat, selectors.join(", ")),
    extractBlock(css("orca-sidebar"), ".orca-section > .orca-section-bar > button:disabled"),
  ]) {
    expect(block).toContain("opacity: 1;");
    expect(block).toContain("color: var(--text-muted);");
  }
  for (const tokens of [lightTokens, darkTokens]) {
    for (const bg of ["--bg-popover", "--bg-sidebar"]) {
      expect(contrastRatio(tokens.get("--text-muted")!, tokens.get(bg)!), bg).toBeGreaterThanOrEqual(4.5);
    }
  }
});

it("Tickets bounds every scrolling panel and keeps badges and disabled controls at AA on both palettes", async () => {
  const { fs, path, repoRoot, lightTokens, darkTokens } = await loadStylesContext();
  const css = stripComments(fs.readFileSync(path.join(repoRoot, "packages/web/src/style.css"), "utf8"));
  for (const selector of [".ticket-lane", ".ticket-list", ".ticket-events"]) {
    const block = extractBlock(css, selector);
    expect(block).toMatch(/max-height: [^;]*dvh/);
    expect(block).toContain("overflow-y: auto;");
  }
  expect(css).toMatch(/@media \(max-width: 900px\)\s*\{[^@]*\.ticket-lane\[data-active="false"\]\s*\{\s*display: none;/);
  expect(extractBlock(css, ".ticket-ui :disabled")).toContain("opacity: 1;");
  for (const selector of [".ticket-badge", ".ticket-ui :disabled"]) {
    const block = extractBlock(css, selector);
    expect(block).toContain("color: var(--text-secondary);");
    expect(block).toContain("background: var(--bg-rail);");
  }
  for (const tokens of [lightTokens, darkTokens]) {
    for (const fg of ["--text-primary", "--text-secondary"]) {
      for (const bg of ["--bg-canvas", "--bg-popover", "--bg-rail", "--bg-active", "--bg-elevated"]) {
        expect(contrastRatio(tokens.get(fg)!, tokens.get(bg)!), fg + " / " + bg).toBeGreaterThanOrEqual(4.5);
      }
    }
  }
});

import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createRoot } from "react-dom/client";
import type { ThreadEvent } from "@hitch/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { MarkdownContent, sanitizeMarkdownUrl, Timeline } from "../src";

const EMOJI_OR_SYMBOL_ICON_RE =
  /[\u{2300}-\u{23FF}\u{25A0}-\u{27BF}\u{2B00}-\u{2BFF}\u{1F300}-\u{1FAFF}\u{2600}-\u{26FF}\u{FE0F}]/u;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function ev(
  seq: number,
  turn_id: string,
  event_kind: ThreadEvent["event_kind"],
  payload: ThreadEvent["payload"],
): ThreadEvent {
  return {
    thread_id: "th-md",
    turn_id,
    item_id: null,
    seq,
    event_kind,
    payload,
    created_at_ms: 1_700_000_000_000 + seq * 100,
  };
}

function assertCleanSvgAndNoEmoji(root: HTMLElement) {
  expect(EMOJI_OR_SYMBOL_ICON_RE.test(root.textContent ?? "")).toBe(false);
  for (const svg of Array.from(root.querySelectorAll("svg"))) {
    if (svg.classList.contains("hitch-logo")) continue;
    expect(svg.classList.contains("hitch-icon")).toBe(true);
    expect(svg.getAttribute("stroke-width")).toBe("1.5");
    expect(svg.getAttribute("stroke")).toBe("currentColor");
  }
}

it("blocks XSS raw HTML tags and non-whitelisted URL schemes while allowing safe external links", () => {
  const malicious = [
    `<script>window.__xss = true; alert("xss")</script>`,
    `<img src="x" onerror="window.__imgXss = true" />`,
    ``,
    `Dangerous links: [js-link](javascript:alert(1)) and [data-link](data:text/html,<script>alert(1)</script>) and [vb-link](vbscript:msgbox(1))`,
    ``,
    `Safe links: [Hitch Docs](https://example.com/docs_(v2)) · [HTTP](http://example.org/status) · [Email](mailto:team@example.com)`,
  ].join("\n");

  const { container } = render(<MarkdownContent content={malicious} />);

  // Raw HTML must never be injected into DOM
  expect(container.querySelector("script")).toBeNull();
  expect(container.querySelector("img")).toBeNull();
  expect(container.textContent).toContain(`<script>window.__xss = true; alert("xss")</script>`);
  expect(container.textContent).toContain(`<img src="x" onerror="window.__imgXss = true" />`);

  // Dangerous links degrade to plain text without <a>
  const links = Array.from(container.querySelectorAll("a"));
  expect(links.map(a => a.textContent)).toEqual(["Hitch Docs", "HTTP", "Email"]);
  expect(container.textContent).toContain("js-link");
  expect(container.textContent).toContain("data-link");
  expect(container.textContent).toContain("vb-link");

  // Whitelisted links enforce target="_blank" rel="noopener noreferrer"
  for (const a of links) {
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer");
  }
  expect(links[0]!.getAttribute("href")).toBe("https://example.com/docs_(v2)");
  expect(links[1]!.getAttribute("href")).toBe("http://example.org/status");
  expect(links[2]!.getAttribute("href")).toBe("mailto:team@example.com");

  // Direct unit check on URL sanitizer
  expect(sanitizeMarkdownUrl("javascript:alert(1)")).toBeNull();
  expect(sanitizeMarkdownUrl("  JaVaScRiPt:alert(1)")).toBeNull();
  expect(sanitizeMarkdownUrl("data:text/html;base64,PHNjcmlwdD4=")).toBeNull();
  expect(sanitizeMarkdownUrl("vbscript:msgbox(1)")).toBeNull();
  expect(sanitizeMarkdownUrl("file:///etc/passwd")).toBeNull();
  expect(sanitizeMarkdownUrl("https://hitch.dev/guide")).toBe("https://hitch.dev/guide");
  expect(sanitizeMarkdownUrl("http://127.0.0.1:9400/health")).toBe("http://127.0.0.1:9400/health");
  expect(sanitizeMarkdownUrl("mailto:ops@hitch.dev")).toBe("mailto:ops@hitch.dev");
});

it("renders headings h1-h4, inline styles, soft breaks, nested & task lists, blockquotes, hr, and scrollable GFM tables", () => {
  const md = [
    "# Heading One",
    "## Heading Two",
    "### Heading Three",
    "#### Heading Four",
    "",
    "Line one with **bold**, *italic*, ~~strike~~, `inline_code`, and snake_case_identifier.",
    "Soft break line two.",
    "",
    "> Quoted note with **emphasis**",
    ">",
    "> Second quote paragraph",
    "",
    "---",
    "",
    "- Unordered alpha",
    "  - Nested child item",
    "  - [x] Done subtask",
    "  - [ ] Pending subtask",
    "- Unordered beta",
    "",
    "1. First step",
    "2. Second step",
    "",
    "| Column | Type | Notes |",
    "| :--- | :---: | ---: |",
    "| `status` | `string \\| number` | Ready |",
    "| `retries` | `u32` | 3 |",
  ].join("\n");

  const { container } = render(<MarkdownContent content={md} />);

  expect(container.querySelector("h1")?.textContent).toBe("Heading One");
  expect(container.querySelector("h2")?.textContent).toBe("Heading Two");
  expect(container.querySelector("h3")?.textContent).toBe("Heading Three");
  expect(container.querySelector("h4")?.textContent).toBe("Heading Four");

  expect(container.querySelector("strong")?.textContent).toBe("bold");
  expect(container.querySelector("em")?.textContent).toBe("italic");
  expect(container.querySelector("del")?.textContent).toBe("strike");
  expect(container.querySelector("code.md-inline-code")?.textContent).toBe("inline_code");
  // snake_case_identifier must not be split into <em>
  expect(container.textContent).toContain("snake_case_identifier");
  expect(Array.from(container.querySelectorAll("em")).map(e => e.textContent)).toEqual(["italic"]);
  // Soft line break rendered inside paragraph
  expect(container.querySelector("p br")).toBeTruthy();

  // Blockquote & HR
  const quote = container.querySelector("blockquote");
  expect(quote).toBeTruthy();
  expect(quote!.textContent).toContain("Quoted note with emphasis");
  expect(quote!.textContent).toContain("Second quote paragraph");
  expect(container.querySelector("hr")).toBeTruthy();

  // Nested lists + task checkboxes + ordered list
  const nestedUl = container.querySelector("ul ul");
  expect(nestedUl).toBeTruthy();
  expect(nestedUl!.textContent).toContain("Nested child item");
  const checkboxes = Array.from(container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'));
  expect(checkboxes).toHaveLength(2);
  expect(checkboxes[0]!.checked).toBe(true);
  expect(checkboxes[1]!.checked).toBe(false);
  expect(container.querySelectorAll("ol > li")).toHaveLength(2);

  // GFM table wrapped in .md-table-wrap with pipe inside inline code preserved
  const tableWrap = container.querySelector(".md-table-wrap");
  expect(tableWrap).toBeTruthy();
  const table = tableWrap!.querySelector("table");
  expect(table).toBeTruthy();
  expect(table!.querySelectorAll("thead th")).toHaveLength(3);
  expect(table!.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(table!.textContent).toContain("string | number");

  assertCleanSvgAndNoEmoji(container);
});

it("renders fenced code blocks with language badge, deterministic syntax highlighting, and one-click copy feedback", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const rustCode = [
    "// Compute factorial",
    "pub fn factorial(n: u64) -> u64 {",
    '    let label = "done";',
    "    println!(\"{label}\");",
    "    if n <= 1 { 1 } else { n * factorial(n - 1) }",
    "}",
  ].join("\n");

  const jsonCode = '{\n  "port": 9400,\n  "enabled": true\n}';
  const md = `\`\`\`rust\n${rustCode}\n\`\`\`\n\n\`\`\`json\n${jsonCode}\n\`\`\``;

  const { container } = render(<MarkdownContent content={md} />);

  const blocks = Array.from(container.querySelectorAll(".md-code-block"));
  expect(blocks).toHaveLength(2);

  // First block: Rust language label + syntax token spans
  const rustBlock = blocks[0] as HTMLElement;
  expect(within(rustBlock).getByText("rust")).toBeTruthy();
  expect(rustBlock.querySelector(".md-tok-comment")?.textContent).toContain("// Compute factorial");
  expect(rustBlock.querySelector(".md-tok-keyword")?.textContent).toBe("pub");
  expect(rustBlock.querySelector(".md-tok-string")?.textContent).toBe('"done"');
  expect(rustBlock.querySelector(".md-tok-number")?.textContent).toBe("1");
  expect(rustBlock.querySelector(".md-tok-type")?.textContent).toBe("u64");
  expect(rustBlock.querySelector(".md-tok-macro")?.textContent).toBe("println!");

  // Second block: JSON property key + number + keyword
  const jsonBlock = blocks[1] as HTMLElement;
  expect(within(jsonBlock).getByText("json")).toBeTruthy();
  expect(jsonBlock.querySelector(".md-tok-property")?.textContent).toBe('"port"');
  expect(jsonBlock.querySelector(".md-tok-number")?.textContent).toBe("9400");
  expect(jsonBlock.querySelector(".md-tok-keyword")?.textContent).toBe("true");

  // Copy button uses Hitch SVG icons (zero Emoji) and copies exact raw code body
  assertCleanSvgAndNoEmoji(container);
  const copyBtn = within(rustBlock).getByRole("button", { name: "复制代码" });
  expect(copyBtn.classList.contains("btn")).toBe(true);
  expect(copyBtn.classList.contains("md-code-copy")).toBe(true);

  await act(async () => {
    fireEvent.click(copyBtn);
    await Promise.resolve();
  });

  expect(writeText).toHaveBeenCalledTimes(1);
  expect(writeText).toHaveBeenCalledWith(rustCode);
  expect(within(rustBlock).getByRole("button", { name: "已复制代码" })).toBe(copyBtn);
  expect(copyBtn.classList.contains("is-copied")).toBe(true);
  expect(copyBtn.title).toBe("已复制代码");

  // Transient confirmation resets after ~1.5s
  act(() => {
    vi.advanceTimersByTime(1600);
  });
  expect(within(rustBlock).getByRole("button", { name: "复制代码" })).toBe(copyBtn);
  expect(copyBtn.classList.contains("is-copied")).toBe(false);
});

it("falls back gracefully when navigator.clipboard.writeText rejects", async () => {
  vi.useFakeTimers();
  const writeText = vi.fn().mockRejectedValue(new Error("Permission denied"));
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const execCommand = vi.fn().mockReturnValue(true);
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: execCommand,
  });

  render(<MarkdownContent content={"```bash\npnpm verify\n```"} />);
  const copyBtn = screen.getByRole("button", { name: "复制代码" });

  await act(async () => {
    fireEvent.click(copyBtn);
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(writeText).toHaveBeenCalledWith("pnpm verify");
  expect(execCommand).toHaveBeenCalledWith("copy");
  expect(screen.getByRole("button", { name: "已复制代码" })).toBe(copyBtn);
});

it("keeps wrapping local to each code block and floats icon actions only for language-free fences", () => {
  const md = "```text\nfirst\n```\n\n```\nsecond";
  const { container, rerender } = render(<MarkdownContent content={md} streaming />);
  const [named, plain] = container.querySelectorAll<HTMLElement>(".md-code-block");
  expect(named!.querySelector(".md-code-header > .md-code-lang")?.textContent).toBe("text");
  expect(named!.querySelector(".md-code-floating-actions")).toBeNull();
  expect(plain!.classList.contains("is-langless")).toBe(true);
  expect(plain!.querySelector(".md-code-header")).toBeNull();
  expect(plain!.getAttribute("data-streaming")).toBe("true");
  for (const actions of [
    named!.querySelector<HTMLElement>(".md-code-header > .md-code-actions")!,
    plain!.querySelector<HTMLElement>(".md-code-floating-actions")!,
  ]) {
    const wrap = within(actions).getByRole("button", { name: "切换自动折行", pressed: false });
    expect(wrap.matches("button.btn.md-code-wrap[type=button]")).toBe(true);
    expect(wrap.title).toBe("开启自动折行");
    expect(wrap.querySelector("svg.hitch-icon")?.getAttribute("aria-hidden")).toBe("true");
    expect(within(actions).getByRole("button", { name: "复制代码" }).title).toBe("复制代码");
    expect(actions.textContent).toBe("");
  }
  assertCleanSvgAndNoEmoji(container);
  const toggle = within(plain!).getByRole("button", { name: "切换自动折行" });
  fireEvent.click(toggle);
  rerender(<MarkdownContent content={md + " line\n```"} />);
  expect(container.querySelectorAll(".md-code-block.is-wrapped")).toHaveLength(1);
  expect(plain!.matches(".is-wrapped.is-langless")).toBe(true);
  expect(plain!.querySelector("code.md-code")?.textContent).toBe("second line");
  expect(toggle.getAttribute("aria-pressed")).toBe("true");
  expect(toggle.classList.contains("is-active")).toBe(true);
  expect(toggle.title).toBe("关闭自动折行");
  fireEvent.click(toggle);
  expect(plain!.classList.contains("is-wrapped")).toBe(false);
});

it("tolerates unclosed streaming fenced code blocks without crashing, flickering, or dropping characters", () => {
  const chunks = [
    "Here is the fix:\n\n```typescript\nconst a = 1;",
    "Here is the fix:\n\n```typescript\nconst a = 1;\nexport function add(x: number): number {\n  return x + a;",
    "Here is the fix:\n\n```typescript\nconst a = 1;\nexport function add(x: number): number {\n  return x + a;\n}\n```",
  ];

  const { container, rerender } = render(<MarkdownContent content={chunks[0]!} />);
  let codeBlock = container.querySelector(".md-code-block") as HTMLElement;
  expect(codeBlock).toBeTruthy();
  expect(codeBlock.getAttribute("data-streaming")).toBe("true");
  expect(within(codeBlock).getByText("typescript")).toBeTruthy();
  expect(codeBlock.querySelector("code")?.textContent).toBe("const a = 1;");

  rerender(<MarkdownContent content={chunks[1]!} />);
  codeBlock = container.querySelector(".md-code-block") as HTMLElement;
  expect(codeBlock).toBeTruthy();
  expect(codeBlock.getAttribute("data-streaming")).toBe("true");
  expect(codeBlock.querySelector("code")?.textContent).toBe(
    "const a = 1;\nexport function add(x: number): number {\n  return x + a;",
  );

  rerender(<MarkdownContent content={chunks[2]!} />);
  codeBlock = container.querySelector(".md-code-block") as HTMLElement;
  expect(codeBlock).toBeTruthy();
  expect(codeBlock.getAttribute("data-streaming")).toBeNull();
  expect(codeBlock.querySelector("code")?.textContent).toBe(
    "const a = 1;\nexport function add(x: number): number {\n  return x + a;\n}",
  );
});

it("Timeline keeps closed history turn Markdown at zero re-parses and zero re-renders during active turn streaming, and preserves raw turn copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const onTurnRender = vi.fn();
  const onMarkdownParse = vi.fn();

  const historyMarkdown = [
    "## Summary",
    "",
    "Updated `Timeline.tsx` safely:",
    "",
    "```rust",
    "fn main() { println!(\"ok\"); }",
    "```",
  ].join("\n");

  const baseEvents: ThreadEvent[] = [
    ev(1, "turn-1", "user_message", { text: "Render markdown safely" }),
    ev(2, "turn-1", "turn_completed", { final_text: historyMarkdown }),
    ev(3, "turn-2", "user_message", { text: "Stream next reply" }),
    ev(4, "turn-2", "assistant_delta", { text: "```ts\nconst x = 1;" }),
  ];

  const { rerender, container } = render(
    <Timeline
      events={baseEvents}
      busy
      onRollback={() => {}}
      onOpenDiff={() => {}}
      onHandoff={() => {}}
      __onTurnRenderForTest={onTurnRender}
      __onMarkdownParseForTest={onMarkdownParse}
    />,
  );

  expect(onTurnRender).toHaveBeenCalledWith("turn-1");
  expect(onTurnRender).toHaveBeenCalledWith("turn-2");
  expect(onMarkdownParse).toHaveBeenCalledWith("turn-1");
  expect(onMarkdownParse).toHaveBeenCalledWith("turn-2");

  // Verify turn-1 rendered rich Markdown heading & code block
  const turn1 = container.querySelector('article[data-turn-id="turn-1"]') as HTMLElement;
  expect(turn1.querySelector("h2")?.textContent).toBe("Summary");
  expect(turn1.querySelector(".md-code-block")).toBeTruthy();

  onTurnRender.mockClear();
  onMarkdownParse.mockClear();

  // Stream 4 incremental deltas into active turn-2
  let current = baseEvents;
  const deltas = ["\nconst y = 2;", "\nexport const z = x + y;", "\n```", "\n\nDone."];
  for (let i = 0; i < deltas.length; i += 1) {
    current = [...current, ev(5 + i, "turn-2", "assistant_delta", { text: deltas[i]! })];
    rerender(
      <Timeline
        events={current}
        busy
        onRollback={() => {}}
        onOpenDiff={() => {}}
        onHandoff={() => {}}
        __onTurnRenderForTest={onTurnRender}
        __onMarkdownParseForTest={onMarkdownParse}
      />,
    );
  }

  // Closed turn-1 MUST have 0 re-renders AND 0 Markdown AST re-parses
  expect(onTurnRender).not.toHaveBeenCalledWith("turn-1");
  expect(onMarkdownParse).not.toHaveBeenCalledWith("turn-1");
  expect(onTurnRender).toHaveBeenCalledWith("turn-2");
  expect(onMarkdownParse).toHaveBeenCalledWith("turn-2");

  // Turn-level "复制" copies the raw Markdown string (not DOM-scraped text)
  const turnToolbar = within(turn1).getByRole("toolbar", { name: "第 1 轮操作" });
  fireEvent.click(within(turnToolbar).getByRole("button", { name: "复制回复" }));
  expect(writeText).toHaveBeenLastCalledWith(historyMarkdown);
  expect(within(turnToolbar).getByRole("button", { name: "已复制回复" }).title).toBe("已复制回复");

  // Code-block-level "复制" copies only the code block body
  await act(async () => {
    fireEvent.click(within(turn1).getByRole("button", { name: "复制代码" }));
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenLastCalledWith('fn main() { println!("ok"); }');

  assertCleanSvgAndNoEmoji(container);
});

it("highlights TS, Bash, Python, SQL, CSS, Diff, and plain fallback while preserving exact code text", () => {
  const samples: Array<{ lang: string; code: string; expectedSelector: string }> = [
    {
      lang: "typescript",
      code: "export interface Config {\n  retries: number;\n  name: string;\n}\nconst cfg: Config = { retries: 3, name: 'ok' };",
      expectedSelector: ".md-tok-keyword",
    },
    {
      lang: "bash",
      code: "# Run tests\nexport NODE_OPTIONS='--max-old-space-size=1024'\npnpm --filter @hitch/web test $TARGET",
      expectedSelector: ".md-tok-property",
    },
    {
      lang: "python",
      code: "@dataclass\ndef compute(x: int) -> int:\n    # double\n    return x * 2",
      expectedSelector: ".md-tok-macro",
    },
    {
      lang: "sql",
      code: "SELECT thread_id, COUNT(*) FROM thread_events WHERE seq > 10 LIMIT 5;",
      expectedSelector: ".md-tok-keyword",
    },
    {
      lang: "css",
      code: "@media (max-width: 650px) {\n  .box { color: var(--accent); padding: 12px; }\n}",
      expectedSelector: ".md-tok-property",
    },
    {
      lang: "diff",
      code: "@@ -1,2 +1,2 @@\n-const oldVal = 1;\n+const newVal = 2;",
      expectedSelector: ".md-tok-diff-add",
    },
    {
      lang: "",
      code: "plain text line 1\nplain text line 2",
      expectedSelector: "code.md-code",
    },
  ];

  const md = samples.map(s => `\`\`\`${s.lang}\n${s.code}\n\`\`\``).join("\n\n");
  const { container } = render(<MarkdownContent content={md} />);
  const blocks = Array.from(container.querySelectorAll(".md-code-block"));
  expect(blocks).toHaveLength(samples.length);

  samples.forEach((sample, idx) => {
    const block = blocks[idx] as HTMLElement;
    expect(block.querySelector(sample.expectedSelector)).toBeTruthy();
    expect(block.querySelector("code")?.textContent).toBe(sample.code);
  });

  // Diff block also highlights deletions
  expect(blocks[5]!.querySelector(".md-tok-diff-del")?.textContent).toContain("-const oldVal = 1;");
  expect(blocks[6]!.getAttribute("data-language")).toBe("text");
  expect(blocks[6]!.querySelector(".md-code-lang")).toBeNull();
});

it("handles unclosed inline streaming tokens, 4-backtick nested fences, and extra XSS vectors safely", async () => {
  const tricky = [
    "Streaming **unclosed bold and `unclosed code and [unclosed](https://example.com",
    "",
    "Control char scheme: [bad](java\tscript:alert(1)) and ![img-xss](javascript:alert(2))",
    "",
    "````markdown",
    "```rust",
    "let nested = true;",
    "```",
    "````",
  ].join("\n");

  const { container } = render(<MarkdownContent content={tricky} />);
  // Unclosed [unclosed](https://example.com must not crash; any autolinked URL must still be safe https://
  const links = Array.from(container.querySelectorAll("a"));
  expect(links.every(a => a.getAttribute("href")?.startsWith("https://"))).toBe(true);
  expect(links.some(a => a.textContent === "bad")).toBe(false);
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector("script")).toBeNull();
  expect(container.textContent).toContain("Streaming **unclosed bold");
  expect(container.textContent).toContain("img-xss");
  expect(container.querySelector(".md-code-block code")?.textContent).toBe(
    "```rust\nlet nested = true;\n```",
  );

  // Static safety check: MarkdownContent.tsx never uses dangerouslySetInnerHTML
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
    readFileSync: (path: string, encoding: "utf8") => string;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
    resolve: (...segments: string[]) => string;
  };
  const baseDir = (import.meta as unknown as { dirname?: string }).dirname ?? ".";
  const source = readFileSync(resolve(baseDir, "../src/MarkdownContent.tsx"), "utf8");
  expect(source).not.toContain("dangerouslySetInnerHTML");
});

it("protects Markdown code copy button specificity (.btn.md-code-copy) and scrollable table wrapper in styles.css", async () => {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
    readFileSync: (path: string, encoding: "utf8") => string;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
    resolve: (...segments: string[]) => string;
  };
  const baseDir = (import.meta as unknown as { dirname?: string }).dirname ?? ".";
  const stylesCss = readFileSync(resolve(baseDir, "../src/styles.css"), "utf8");

  expect(stylesCss).toMatch(/\.btn\.md-code-copy\s*\{/);
  expect(stylesCss).toMatch(/\.md-table-wrap\s*\{[\s\S]*?overflow-x:\s*auto/);
});

it("never nests <a> elements inside Markdown link labels (autolinks, angle links, and nested Markdown links)", () => {
  const md = [
    "[https://example.com](https://example.com/docs_(v2))",
    "[**https://example.org**](https://example.org/bold-target)",
    "[<https://angle.example.com>](https://example.com/angle-target)",
    "[outer [inner](https://inner.example.com)](https://example.com/outer-target)",
  ].join("\n\n");

  const { container } = render(<MarkdownContent content={md} />);

  // Must never emit nested <a> inside <a>
  expect(container.querySelector("a a")).toBeNull();

  const links = Array.from(container.querySelectorAll("a"));
  expect(links).toHaveLength(4);

  expect(links[0]!.getAttribute("href")).toBe("https://example.com/docs_(v2)");
  expect(links[0]!.textContent).toBe("https://example.com");

  expect(links[1]!.getAttribute("href")).toBe("https://example.org/bold-target");
  expect(links[1]!.querySelector("strong")?.textContent).toBe("https://example.org");

  expect(links[2]!.getAttribute("href")).toBe("https://example.com/angle-target");
  expect(links[2]!.textContent).toBe("<https://angle.example.com>");

  expect(links[3]!.getAttribute("href")).toBe("https://example.com/outer-target");
  expect(links[3]!.textContent).toBe("outer [inner](https://inner.example.com)");
});

it("hides streaming closing fence prefix until disambiguated or streaming ends, and Timeline passes streaming only to the last block of an active turn", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  // 1. Streaming char-by-char closing fence: ` -> `` -> ```
  const { container, rerender } = render(
    <MarkdownContent content={"```rust\nfn main() {}\n`"} streaming />,
  );
  let codeBlock = container.querySelector(".md-code-block") as HTMLElement;
  expect(codeBlock.getAttribute("data-streaming")).toBe("true");
  expect(codeBlock.querySelector("code")?.textContent).toBe("fn main() {}");

  await act(async () => {
    fireEvent.click(within(codeBlock).getByRole("button", { name: "复制代码" }));
    await Promise.resolve();
  });
  expect(writeText).toHaveBeenLastCalledWith("fn main() {}");

  // Up to 3 leading spaces + 2 backticks is still a closing fence candidate
  rerender(<MarkdownContent content={"```rust\nfn main() {}\n   ``"} streaming />);
  codeBlock = container.querySelector(".md-code-block") as HTMLElement;
  expect(codeBlock.getAttribute("data-streaming")).toBe("true");
  expect(codeBlock.querySelector("code")?.textContent).toBe("fn main() {}");

  // Once closed with ```, body stays identical and data-streaming clears
  rerender(<MarkdownContent content={"```rust\nfn main() {}\n```"} streaming />);
  codeBlock = container.querySelector(".md-code-block") as HTMLElement;
  expect(codeBlock.getAttribute("data-streaming")).toBeNull();
  expect(codeBlock.querySelector("code")?.textContent).toBe("fn main() {}");

  // 2. Non-closing continuation immediately restores literal characters
  rerender(<MarkdownContent content={"```rust\nfn main() {}\n`"} streaming />);
  expect(container.querySelector(".md-code-block code")?.textContent).toBe("fn main() {}");

  rerender(<MarkdownContent content={"```rust\nfn main() {}\n`not-a-fence`"} streaming />);
  expect(container.querySelector(".md-code-block code")?.textContent).toBe("fn main() {}\n`not-a-fence`");

  // 4-space indent or mismatched fence char is NOT a closing candidate
  rerender(<MarkdownContent content={"```rust\nfn main() {}\n    `"} streaming />);
  expect(container.querySelector(".md-code-block code")?.textContent).toBe("fn main() {}\n    `");

  rerender(<MarkdownContent content={"```rust\nfn main() {}\n~"} streaming />);
  expect(container.querySelector(".md-code-block code")?.textContent).toBe("fn main() {}\n~");

  // 3. When streaming turns false (or default false), pending candidate prefix restores immediately
  rerender(<MarkdownContent content={"```rust\nfn main() {}\n``"} streaming />);
  expect(container.querySelector(".md-code-block code")?.textContent).toBe("fn main() {}");

  rerender(<MarkdownContent content={"```rust\nfn main() {}\n``"} streaming={false} />);
  expect(container.querySelector(".md-code-block code")?.textContent).toBe("fn main() {}\n``");

  rerender(<MarkdownContent content={"```rust\nfn main() {}\n``"} />);
  expect(container.querySelector(".md-code-block code")?.textContent).toBe("fn main() {}\n``");

  // 4. Timeline passes streaming=true ONLY to the last block of an active turn
  const activeEvents: ThreadEvent[] = [
    ev(1, "turn-1", "user_message", { text: "Completed turn" }),
    ev(2, "turn-1", "turn_completed", { final_text: "```rust\nlet done = 1;\n``" }),
    ev(3, "turn-2", "user_message", { text: "Active turn" }),
    ev(4, "turn-2", "assistant_delta", { text: "```rust\nlet first = 1;\n``" }),
    ev(5, "turn-2", "tool_call", { text: "read_file" }),
    ev(6, "turn-2", "assistant_delta", { text: "```rust\nfn main() {}\n``" }),
  ];

  const timelineRender = render(
    <Timeline
      events={activeEvents}
      busy
      onRollback={() => {}}
      onOpenDiff={() => {}}
      onHandoff={() => {}}
    />,
  );

  const turn1Codes = timelineRender.container.querySelectorAll('article[data-turn-id="turn-1"] .md-code-block code');
  expect(turn1Codes).toHaveLength(1);
  expect(turn1Codes[0]!.textContent).toBe("let done = 1;\n``");

  const turn2Codes = timelineRender.container.querySelectorAll('article[data-turn-id="turn-2"] .md-code-block code');
  expect(turn2Codes).toHaveLength(2);
  // Earlier assistant block before tool_call is not the last block -> not streaming
  expect(turn2Codes[0]!.textContent).toBe("let first = 1;\n``");
  // Final assistant block of live turn -> streaming hides candidate closing prefix
  expect(turn2Codes[1]!.textContent).toBe("fn main() {}");

  // Once turn-2 completes, streaming becomes false and the literal prefix restores
  timelineRender.rerender(
    <Timeline
      events={[...activeEvents, ev(7, "turn-2", "turn_completed", {})]}
      busy={false}
      onRollback={() => {}}
      onOpenDiff={() => {}}
      onHandoff={() => {}}
    />,
  );
  const turn2CodesAfter = timelineRender.container.querySelectorAll(
    'article[data-turn-id="turn-2"] .md-code-block code',
  );
  expect(turn2CodesAfter[1]!.textContent).toBe("fn main() {}\n``");
});

it("clears code copy state on code change and ignores stale or unmounted clipboard settlements without fallback or timer leaks", async () => {
  vi.useFakeTimers();

  const createDeferred = () => {
    let resolve!: () => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  // 1. Copying code A then appending to AB resets "已复制" and clears the 1500ms timer
  const writeImmediate = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: writeImmediate },
  });

  const view1 = render(<MarkdownContent content={"```ts\nconst a = 1;\n```"} />);
  await act(async () => {
    fireEvent.click(within(view1.container).getByRole("button", { name: "复制代码" }));
    await Promise.resolve();
  });
  expect(within(view1.container).getByRole("button", { name: "已复制代码" })).toBeTruthy();
  expect(vi.getTimerCount()).toBe(1);

  view1.rerender(<MarkdownContent content={"```ts\nconst a = 1;\nconst b = 2;\n```"} />);
  expect(within(view1.container).queryByRole("button", { name: "已复制代码" })).toBeNull();
  expect(within(view1.container).getByRole("button", { name: "复制代码" }).title).toBe("复制代码");
  expect(vi.getTimerCount()).toBe(0);
  view1.unmount();

  // 2. Rejecting a stale writeText(A) after code changed to AB must NOT fallback-copy A or schedule a timer
  const dStaleReject = createDeferred();
  const writeStale = vi.fn().mockReturnValue(dStaleReject.promise);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: writeStale },
  });
  const execCommand = vi.fn().mockReturnValue(true);
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: execCommand,
  });

  const view2 = render(<MarkdownContent content={"```ts\nconst oldCode = 1;\n```"} />);
  fireEvent.click(within(view2.container).getByRole("button", { name: "复制代码" }));
  expect(writeStale).toHaveBeenCalledWith("const oldCode = 1;");

  view2.rerender(<MarkdownContent content={"```ts\nconst oldCode = 1;\nconst nextCode = 2;\n```"} />);

  await act(async () => {
    dStaleReject.reject(new Error("stale permission denied"));
    await Promise.resolve();
    await Promise.resolve();
  });

  expect(execCommand).not.toHaveBeenCalled();
  expect(within(view2.container).queryByRole("button", { name: "已复制代码" })).toBeNull();
  expect(within(view2.container).queryByRole("button", { name: "复制代码失败" })).toBeNull();
  expect(within(view2.container).getByRole("button", { name: "复制代码" }).title).toBe("复制代码");
  expect(vi.getTimerCount()).toBe(0);
  view2.unmount();

  // 3a. Settling writeText (resolve) after unmount must NOT schedule a new 1500ms timer
  const dUnmountResolve = createDeferred();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockReturnValue(dUnmountResolve.promise) },
  });

  const view3 = render(<MarkdownContent content={"```ts\nconst u1 = 1;\n```"} />);
  fireEvent.click(within(view3.container).getByRole("button", { name: "复制代码" }));
  view3.unmount();

  await act(async () => {
    dUnmountResolve.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(vi.getTimerCount()).toBe(0);

  // 3b. Settling writeText (reject) after unmount must NOT fallback-copy or schedule a timer
  const dUnmountReject = createDeferred();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn().mockReturnValue(dUnmountReject.promise) },
  });
  execCommand.mockClear();

  const view4 = render(<MarkdownContent content={"```ts\nconst u2 = 2;\n```"} />);
  fireEvent.click(within(view4.container).getByRole("button", { name: "复制代码" }));
  view4.unmount();

  await act(async () => {
    dUnmountReject.reject(new Error("unmounted failure"));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(execCommand).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

function createDeferred() {
  let resolve!: () => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitForMutation(
  host: HTMLElement,
  predicate: () => boolean,
  onMatched?: () => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const observer = new MutationObserver(() => {
      if (!predicate()) return;
      observer.disconnect();
      try {
        onMatched?.();
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    observer.observe(host, { childList: true, subtree: true, characterData: true, attributes: true });
    if (predicate()) {
      observer.disconnect();
      try {
        onMatched?.();
        resolve();
      } catch (err) {
        reject(err);
      }
    }
  });
}

async function flushMacrotask() {
  await new Promise<void>(resolve => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      resolve();
    };
    channel.port2.postMessage(null);
  });
}

async function unmountCreateRoot(root: ReturnType<typeof createRoot>, host: HTMLElement) {
  root.unmount();
  await flushMacrotask();
  host.remove();
}

it("createRoot + MutationObserver: resets copied UI on first committed frame when code changes from A to AB", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    const mounted = waitForMutation(host, () => host.querySelector("code")?.textContent === "const A = 1;");
    root.render(<MarkdownContent content={"```ts\nconst A = 1;\n```"} />);
    await mounted;
    await flushMacrotask();

    const copiedCommitted = waitForMutation(
      host,
      () => host.querySelector(".md-code-copy.is-copied")?.getAttribute("aria-label") === "已复制代码",
    );
    fireEvent.click(host.querySelector(".md-code-copy") as HTMLElement);
    await copiedCommitted;
    expect(vi.getTimerCount()).toBe(1);

    let firstFrameTitle: string | null | undefined;
    let firstFrameAria: string | null | undefined;
    let firstFrameHasCopiedClass: boolean | undefined;
    let timersAtFirstCommit: number | undefined;

    const updated = waitForMutation(
      host,
      () => host.querySelector("code")?.textContent === "const A = 1;\nconst B = 2;",
      () => {
        const btn = host.querySelector(".md-code-copy");
        firstFrameTitle = btn?.getAttribute("title");
        firstFrameAria = btn?.getAttribute("aria-label");
        firstFrameHasCopiedClass = btn?.classList.contains("is-copied");
        timersAtFirstCommit = vi.getTimerCount();
      },
    );
    root.render(<MarkdownContent content={"```ts\nconst A = 1;\nconst B = 2;\n```"} />);
    await updated;

    expect(firstFrameTitle).toBe("复制代码");
    expect(firstFrameAria).toBe("复制代码");
    expect(firstFrameHasCopiedClass).toBe(false);
    expect(timersAtFirstCommit).toBe(0);
  } finally {
    await unmountCreateRoot(root, host);
  }
});

it("createRoot + MutationObserver: rejecting stale writeText(A) right after A->AB DOM commit does not fallback-copy A or schedule a timer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deferred = createDeferred();
  const writeText = vi.fn().mockReturnValue(deferred.promise);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const execCommand = vi.fn().mockReturnValue(true);
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: execCommand,
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    const mounted = waitForMutation(host, () => host.querySelector("code")?.textContent === "const A = 1;");
    root.render(<MarkdownContent content={"```ts\nconst A = 1;\n```"} />);
    await mounted;
    await flushMacrotask();

    fireEvent.click(host.querySelector(".md-code-copy") as HTMLElement);
    expect(writeText).toHaveBeenCalledWith("const A = 1;");

    const updated = waitForMutation(
      host,
      () => host.querySelector("code")?.textContent === "const A = 1;\nconst B = 2;",
      () => {
        deferred.reject(new Error("stale reject before passive effect"));
      },
    );
    root.render(<MarkdownContent content={"```ts\nconst A = 1;\nconst B = 2;\n```"} />);
    await updated;
    await Promise.resolve();
    await Promise.resolve();

    expect(execCommand).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(host.querySelector(".md-code-copy")?.getAttribute("aria-label")).toBe("复制代码");
  } finally {
    await unmountCreateRoot(root, host);
  }
});

it("createRoot + MutationObserver: rejecting writeText(A) right on unmount DOM removal does not fallback-copy A or schedule a timer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deferred = createDeferred();
  const writeText = vi.fn().mockReturnValue(deferred.promise);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  const execCommand = vi.fn().mockReturnValue(true);
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    value: execCommand,
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    const mounted = waitForMutation(host, () => host.querySelector("code")?.textContent === "const A = 1;");
    root.render(<MarkdownContent content={"```ts\nconst A = 1;\n```"} />);
    await mounted;
    await flushMacrotask();

    fireEvent.click(host.querySelector(".md-code-copy") as HTMLElement);
    expect(writeText).toHaveBeenCalledWith("const A = 1;");

    const unmounted = waitForMutation(
      host,
      () => host.querySelector(".md-code-block") === null,
      () => {
        deferred.reject(new Error("unmount reject before passive cleanup"));
      },
    );
    root.render(null);
    await unmounted;
    await Promise.resolve();
    await Promise.resolve();

    expect(execCommand).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await unmountCreateRoot(root, host);
  }
});

it("createRoot + MutationObserver: resolving writeText(A) right on unmount DOM removal does not schedule a 1500ms timer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const deferred = createDeferred();
  const writeText = vi.fn().mockReturnValue(deferred.promise);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });

  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);

  try {
    const mounted = waitForMutation(host, () => host.querySelector("code")?.textContent === "const A = 1;");
    root.render(<MarkdownContent content={"```ts\nconst A = 1;\n```"} />);
    await mounted;
    await flushMacrotask();

    fireEvent.click(host.querySelector(".md-code-copy") as HTMLElement);
    expect(writeText).toHaveBeenCalledWith("const A = 1;");

    const unmounted = waitForMutation(
      host,
      () => host.querySelector(".md-code-block") === null,
      () => {
        deferred.resolve();
      },
    );
    root.render(null);
    await unmounted;
    await Promise.resolve();
    await Promise.resolve();

    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await unmountCreateRoot(root, host);
  }
});

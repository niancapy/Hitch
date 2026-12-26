import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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
  expect(within(rustBlock).getByText("已复制")).toBeTruthy();

  // Transient confirmation resets after ~1.5s
  act(() => {
    vi.advanceTimersByTime(1600);
  });
  expect(within(rustBlock).getByText("复制")).toBeTruthy();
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
  expect(screen.getByText("已复制")).toBeTruthy();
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
      onInspectTrace={() => {}}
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
        onInspectTrace={() => {}}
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
  fireEvent.click(within(turnToolbar).getByRole("button", { name: "复制" }));
  expect(writeText).toHaveBeenLastCalledWith(historyMarkdown);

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
  // Unspecified language displays "text"
  expect(within(blocks[6] as HTMLElement).getByText("text")).toBeTruthy();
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

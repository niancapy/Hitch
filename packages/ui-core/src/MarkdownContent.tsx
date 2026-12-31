import { Fragment, memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { IconAlertTriangle, IconCheck, IconCopy } from "./icons";
import { tokenizeCode } from "./markdownSyntax";
import { Button } from "./primitives";

const MAX_BLOCKQUOTE_DEPTH = 8;
const MAX_LIST_DEPTH = 8;
const MAX_INLINE_DEPTH = 8;
const COPY_FEEDBACK_MS = 1500;

export type TableAlign = "left" | "center" | "right" | null;

export type ListItemNode = {
  text: string;
  checked?: boolean;
  children: MarkdownBlock[];
};

export type MarkdownBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { kind: "paragraph"; lines: string[] }
  | { kind: "code"; language: string; code: string; unclosed: boolean }
  | { kind: "blockquote"; blocks: MarkdownBlock[] }
  | { kind: "hr" }
  | { kind: "list"; ordered: boolean; start: number; items: ListItemNode[] }
  | { kind: "table"; headers: string[]; alignments: TableAlign[]; rows: string[][] };

/**
 * Strict URL whitelist for Markdown links.
 * Allows only `http://`, `https://`, and `mailto:`; rejects `javascript:`, `data:`,
 * `vbscript:`, control characters, and any other scheme.
 */
export function sanitizeMarkdownUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Reject ASCII control chars or whitespace embedded in scheme/URL
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  if (!/^(?:https?:\/\/|mailto:)/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:") {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function matchFenceOpen(line: string): { char: "`" | "~"; len: number; language: string } | null {
  const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return null;
  const fence = match[1]!;
  const info = match[2] ?? "";
  const char = fence[0] as "`" | "~";
  // CommonMark: backtick fence info strings cannot contain backticks
  if (char === "`" && info.includes("`")) return null;
  const rawLang = info.trim().split(/\s+/)[0] ?? "";
  const safeLang = rawLang.replace(/[^a-zA-Z0-9_+#.-]/g, "").toLowerCase();
  return { char, len: fence.length, language: safeLang };
}

function isFenceClose(line: string, char: "`" | "~", minLen: number): boolean {
  const match = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  if (!match) return false;
  const fence = match[1]!;
  return fence[0] === char && fence.length >= minLen;
}

function isStreamingFenceClosePrefix(line: string, char: "`" | "~", fenceLen: number): boolean {
  const match = /^ {0,3}(`+|~+)$/.exec(line);
  if (!match) return false;
  const run = match[1]!;
  return run[0] === char && run.length >= 1 && run.length < fenceLen;
}

function matchHeading(line: string): { level: 1 | 2 | 3 | 4; text: string } | null {
  const match = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/.exec(line);
  if (!match) return null;
  const rawLevel = match[1]!.length;
  const level = Math.min(rawLevel, 4) as 1 | 2 | 3 | 4;
  return { level, text: match[2]!.trim() };
}

function isHorizontalRule(line: string): boolean {
  return /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/.test(line.trim());
}

function isBlockquoteLine(line: string): boolean {
  return /^ {0,3}>/.test(line);
}

type ListMarkerMatch = {
  indent: number;
  ordered: boolean;
  start: number;
  content: string;
  checked?: boolean;
};

function countIndent(line: string): number {
  let spaces = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") spaces += 1;
    else if (line[i] === "\t") spaces += 2;
    else break;
  }
  return spaces;
}

function matchListMarker(line: string): ListMarkerMatch | null {
  const normalized = line.replace(/^\t+/, tabs => "  ".repeat(tabs.length));
  const ul = /^( *)([-*+])\s+(.*)$/.exec(normalized);
  if (ul) {
    const rawContent = ul[3]!;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(rawContent);
    if (task) {
      return {
        indent: ul[1]!.length,
        ordered: false,
        start: 1,
        checked: task[1]!.toLowerCase() === "x",
        content: task[2]!,
      };
    }
    return {
      indent: ul[1]!.length,
      ordered: false,
      start: 1,
      content: rawContent,
    };
  }
  const ol = /^( *)(\d{1,9})[.)]\s+(.*)$/.exec(normalized);
  if (ol) {
    const start = Number.parseInt(ol[2]!, 10);
    return {
      indent: ol[1]!.length,
      ordered: true,
      start: Number.isSafeInteger(start) && start >= 0 ? start : 1,
      content: ol[3]!,
    };
  }
  return null;
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);

  const cells: string[] = [];
  let current = "";
  let i = 0;
  let inCodeTicks = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (trimmed[i + tickLen] === "`") tickLen += 1;
      if (inCodeTicks === 0) {
        inCodeTicks = tickLen;
      } else if (inCodeTicks === tickLen) {
        inCodeTicks = 0;
      }
      current += trimmed.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }
    if (ch === "|" && inCodeTicks === 0) {
      cells.push(current.trim());
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  if (!line.includes("|") && !/^\s*:?-{3,}:?\s*$/.test(line)) return null;
  const cells = splitTableCells(line);
  if (cells.length === 0) return null;
  const alignments: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    if (left && right) alignments.push("center");
    else if (right) alignments.push("right");
    else if (left) alignments.push("left");
    else alignments.push(null);
  }
  return alignments;
}

function isTableStart(lines: readonly string[], index: number): TableAlign[] | null {
  if (index + 1 >= lines.length) return null;
  const headerLine = lines[index]!;
  const sepLine = lines[index + 1]!;
  if (!headerLine.includes("|")) return null;
  const alignments = parseTableSeparator(sepLine);
  if (!alignments) return null;
  const headers = splitTableCells(headerLine);
  if (headers.length !== alignments.length) return null;
  return alignments;
}

function isBlockBoundary(lines: readonly string[], index: number): boolean {
  const line = lines[index]!;
  if (!line.trim()) return true;
  if (matchFenceOpen(line)) return true;
  if (matchHeading(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (isBlockquoteLine(line)) return true;
  if (matchListMarker(line)) return true;
  if (isTableStart(lines, index)) return true;
  return false;
}

function parseListBlock(
  lines: readonly string[],
  startIndex: number,
  depth: number,
): { block: Extract<MarkdownBlock, { kind: "list" }>; nextIndex: number } {
  const first = matchListMarker(lines[startIndex]!)!;
  const baseIndent = first.indent;
  const ordered = first.ordered;
  const start = first.start;
  const items: ListItemNode[] = [];
  let i = startIndex;

  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      // Check if list continues at the same indent after a single blank line
      if (i + 1 < lines.length) {
        const nextMarker = matchListMarker(lines[i + 1]!);
        if (nextMarker && nextMarker.indent === baseIndent && nextMarker.ordered === ordered) {
          i += 1;
          continue;
        }
      }
      break;
    }

    const marker = matchListMarker(line);
    if (!marker || marker.indent < baseIndent || (marker.indent === baseIndent && marker.ordered !== ordered)) {
      break;
    }

    if (marker.indent > baseIndent) {
      // Nested list attached to previous item
      if (items.length > 0 && depth < MAX_LIST_DEPTH) {
        const nested = parseListBlock(lines, i, depth + 1);
        items.at(-1)!.children.push(nested.block);
        i = nested.nextIndex;
        continue;
      }
      break;
    }

    // Same-level list item
    const item: ListItemNode = {
      text: marker.content,
      checked: marker.checked,
      children: [],
    };
    items.push(item);
    i += 1;

    // Collect nested list or indented continuation lines
    while (i < lines.length) {
      const nextLine = lines[i]!;
      if (!nextLine.trim()) break;
      const nextMarker = matchListMarker(nextLine);
      if (nextMarker) {
        if (nextMarker.indent > baseIndent && depth < MAX_LIST_DEPTH) {
          const nested = parseListBlock(lines, i, depth + 1);
          item.children.push(nested.block);
          i = nested.nextIndex;
          continue;
        }
        break;
      }
      if (countIndent(nextLine) > baseIndent && !matchFenceOpen(nextLine) && !isBlockquoteLine(nextLine)) {
        item.text += "\n" + nextLine.trim();
        i += 1;
        continue;
      }
      break;
    }
  }

  return {
    block: { kind: "list", ordered, start, items },
    nextIndex: i,
  };
}

function parseBlocksInternal(lines: readonly string[], depth: number, streaming: boolean): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Skip blank lines
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (streaming unclosed-fence tolerant)
    const fence = matchFenceOpen(line);
    if (fence) {
      const codeLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const candidate = lines[i]!;
        if (isFenceClose(candidate, fence.char, fence.len)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(candidate);
        i += 1;
      }
      if (!closed && streaming && codeLines.length > 0) {
        const tail = codeLines.at(-1)!;
        if (isStreamingFenceClosePrefix(tail, fence.char, fence.len)) {
          codeLines.pop();
        }
      }
      blocks.push({
        kind: "code",
        language: fence.language,
        code: codeLines.join("\n"),
        unclosed: !closed,
      });
      continue;
    }

    // 2. ATX Heading (h1-h4)
    const heading = matchHeading(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading.level, text: heading.text });
      i += 1;
      continue;
    }

    // 3. Horizontal rule
    if (isHorizontalRule(line)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    // 4. Blockquote
    if (isBlockquoteLine(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && isBlockquoteLine(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^ {0,3}>\s?/, ""));
        i += 1;
      }
      const isAtStreamEnd = streaming && i === lines.length;
      const innerBlocks =
        depth < MAX_BLOCKQUOTE_DEPTH
          ? parseBlocksInternal(quoteLines, depth + 1, isAtStreamEnd)
          : [{ kind: "paragraph" as const, lines: quoteLines }];
      blocks.push({ kind: "blockquote", blocks: innerBlocks });
      continue;
    }

    // 5. GFM Table
    const alignments = isTableStart(lines, i);
    if (alignments) {
      const headers = splitTableCells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        if (matchFenceOpen(rowLine) || matchHeading(rowLine) || isBlockquoteLine(rowLine)) break;
        const cells = splitTableCells(rowLine);
        while (cells.length < headers.length) cells.push("");
        rows.push(cells.slice(0, headers.length));
        i += 1;
      }
      blocks.push({ kind: "table", headers, alignments, rows });
      continue;
    }

    // 6. Ordered / Unordered / Task List
    if (matchListMarker(line)) {
      const parsed = parseListBlock(lines, i, 0);
      blocks.push(parsed.block);
      i = parsed.nextIndex;
      continue;
    }

    // 7. Paragraph (with soft line breaks preserved)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockBoundary(lines, i)) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ kind: "paragraph", lines: paraLines });
  }

  return blocks;
}

export function parseMarkdownBlocks(markdown: string, options?: { streaming?: boolean }): MarkdownBlock[] {
  if (!markdown) return [];
  const normalized = markdown.replace(/\r\n?/g, "\n");
  return parseBlocksInternal(normalized.split("\n"), 0, Boolean(options?.streaming));
}

function isWordChar(ch: string | undefined): boolean {
  if (!ch) return false;
  return /[A-Za-z0-9_]/.test(ch);
}

function findMatchingBracket(text: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (text[i + tickLen] === "`") tickLen += 1;
      const closeTicks = text.indexOf("`".repeat(tickLen), i + tickLen);
      if (closeTicks !== -1) {
        i = closeTicks + tickLen;
        continue;
      }
    }
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

function findLinkUrlEnd(text: string, openParenIndex: number): { url: string; closeParenIndex: number } | null {
  let depth = 1;
  let i = openParenIndex + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        const inner = text.slice(openParenIndex + 1, i).trim();
        // Strip optional angle brackets <url> and optional title "title"
        let url = inner;
        if (url.startsWith("<")) {
          const gt = url.indexOf(">");
          if (gt !== -1) url = url.slice(1, gt);
        } else {
          const spaceIdx = url.search(/\s/);
          if (spaceIdx !== -1) url = url.slice(0, spaceIdx);
        }
        return { url, closeParenIndex: i };
      }
    }
    i += 1;
  }
  return null;
}

function findClosingDelimiter(text: string, from: number, delim: string, requireNonWordBoundary: boolean): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let tickLen = 1;
      while (text[i + tickLen] === "`") tickLen += 1;
      const closeTicks = text.indexOf("`".repeat(tickLen), i + tickLen);
      if (closeTicks !== -1) {
        i = closeTicks + tickLen;
        continue;
      }
    }
    if (text.startsWith(delim, i)) {
      const prev = text[i - 1];
      const next = text[i + delim.length];
      if (prev && !/\s/.test(prev) && (!requireNonWordBoundary || !isWordChar(next))) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

function renderInline(text: string, depth: number, keyPrefix: string, allowLinks = true): ReactNode[] {
  if (!text) return [];
  if (depth >= MAX_INLINE_DEPTH) return [text];

  const nodes: ReactNode[] = [];
  let plainBuffer = "";
  let i = 0;
  let tokenIdx = 0;

  const flushPlain = () => {
    if (plainBuffer) {
      nodes.push(plainBuffer);
      plainBuffer = "";
    }
  };

  while (i < text.length) {
    const ch = text[i]!;

    // 1. Backslash escape for ASCII punctuation
    if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!~|<>]/.test(text[i + 1]!)) {
      plainBuffer += text[i + 1]!;
      i += 2;
      continue;
    }

    // 2. Inline code span (`...`)
    if (ch === "`") {
      let tickLen = 1;
      while (text[i + tickLen] === "`") tickLen += 1;
      const delim = "`".repeat(tickLen);
      const closeIdx = text.indexOf(delim, i + tickLen);
      if (closeIdx !== -1) {
        flushPlain();
        let inner = text.slice(i + tickLen, closeIdx);
        if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && /[^ ]/.test(inner)) {
          inner = inner.slice(1, -1);
        }
        nodes.push(
          <code key={`${keyPrefix}-c-${tokenIdx++}`} className="md-inline-code">
            {inner}
          </code>,
        );
        i = closeIdx + tickLen;
        continue;
      }
      plainBuffer += delim;
      i += tickLen;
      continue;
    }

    // 3. Markdown image syntax ![alt](url) -> degrade safely to plain alt text (no unverified external image / XSS)
    if (ch === "!" && text[i + 1] === "[") {
      const closeBracket = findMatchingBracket(text, i + 1);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const parsed = findLinkUrlEnd(text, closeBracket + 1);
        if (parsed) {
          const alt = text.slice(i + 2, closeBracket);
          plainBuffer += alt || parsed.url;
          i = parsed.closeParenIndex + 1;
          continue;
        }
      }
    }

    // 4. Markdown link [label](url) with strict URL whitelist
    if (allowLinks && ch === "[") {
      const closeBracket = findMatchingBracket(text, i);
      if (closeBracket !== -1 && text[closeBracket + 1] === "(") {
        const parsed = findLinkUrlEnd(text, closeBracket + 1);
        if (parsed) {
          const label = text.slice(i + 1, closeBracket);
          const safeUrl = sanitizeMarkdownUrl(parsed.url);
          flushPlain();
          if (safeUrl) {
            nodes.push(
              <a
                key={`${keyPrefix}-a-${tokenIdx++}`}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="md-link"
              >
                {renderInline(label, depth + 1, `${keyPrefix}-al-${tokenIdx}`, false)}
              </a>,
            );
          } else {
            // Degrade blocked URLs (javascript:, data:, vbscript:, etc.) safely to plain text
            nodes.push(label);
          }
          i = parsed.closeParenIndex + 1;
          continue;
        }
      }
    }

    // 5. Angle-bracket autolink <https://...> or <mailto:...>
    if (allowLinks && ch === "<") {
      const gt = text.indexOf(">", i + 1);
      if (gt !== -1 && gt - i < 2048) {
        const candidate = text.slice(i + 1, gt);
        if (!/\s/.test(candidate)) {
          const safeUrl = sanitizeMarkdownUrl(candidate);
          if (safeUrl) {
            flushPlain();
            nodes.push(
              <a
                key={`${keyPrefix}-aa-${tokenIdx++}`}
                href={safeUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="md-link"
              >
                {candidate}
              </a>,
            );
            i = gt + 1;
            continue;
          }
        }
      }
    }

    // 6. Bare http:// or https:// autolink
    if (
      allowLinks &&
      (ch === "h" || ch === "H") &&
      (i === 0 || /[\s([{"']/.test(text[i - 1]!)) &&
      /^https?:\/\/[^\s<>]+/i.test(text.slice(i))
    ) {
      const urlMatch = /^https?:\/\/[^\s<>]+/i.exec(text.slice(i));
      if (urlMatch) {
        let rawUrl = urlMatch[0]!;
        while (rawUrl.length > 0 && /[.,;:!?)'"]$/.test(rawUrl)) {
          if (rawUrl.endsWith(")")) {
            const opens = (rawUrl.match(/\(/g) ?? []).length;
            const closes = (rawUrl.match(/\)/g) ?? []).length;
            if (closes <= opens) break;
          }
          rawUrl = rawUrl.slice(0, -1);
        }
        const safeUrl = sanitizeMarkdownUrl(rawUrl);
        if (safeUrl) {
          flushPlain();
          nodes.push(
            <a
              key={`${keyPrefix}-au-${tokenIdx++}`}
              href={safeUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="md-link"
            >
              {rawUrl}
            </a>,
          );
          i += rawUrl.length;
          continue;
        }
      }
    }

    // 7. Strikethrough ~~text~~
    if (ch === "~" && text[i + 1] === "~" && text[i + 2] && !/\s/.test(text[i + 2]!)) {
      const closeIdx = findClosingDelimiter(text, i + 2, "~~", false);
      if (closeIdx !== -1) {
        flushPlain();
        nodes.push(
          <del key={`${keyPrefix}-d-${tokenIdx++}`}>
            {renderInline(text.slice(i + 2, closeIdx), depth + 1, `${keyPrefix}-dl-${tokenIdx}`, allowLinks)}
          </del>,
        );
        i = closeIdx + 2;
        continue;
      }
    }

    // 8. Bold + Italic ***text*** or ___text___
    if ((ch === "*" || ch === "_") && text[i + 1] === ch && text[i + 2] === ch) {
      const delim = ch.repeat(3);
      const needsBoundary = ch === "_";
      if ((!needsBoundary || !isWordChar(text[i - 1])) && text[i + 3] && !/\s/.test(text[i + 3]!)) {
        const closeIdx = findClosingDelimiter(text, i + 3, delim, needsBoundary);
        if (closeIdx !== -1) {
          flushPlain();
          nodes.push(
            <strong key={`${keyPrefix}-bi-${tokenIdx++}`}>
              <em>{renderInline(text.slice(i + 3, closeIdx), depth + 1, `${keyPrefix}-bil-${tokenIdx}`, allowLinks)}</em>
            </strong>,
          );
          i = closeIdx + 3;
          continue;
        }
      }
    }

    // 9. Bold **text** or __text__
    if ((ch === "*" || ch === "_") && text[i + 1] === ch) {
      const delim = ch + ch;
      const needsBoundary = ch === "_";
      if ((!needsBoundary || !isWordChar(text[i - 1])) && text[i + 2] && !/\s/.test(text[i + 2]!)) {
        const closeIdx = findClosingDelimiter(text, i + 2, delim, needsBoundary);
        if (closeIdx !== -1) {
          flushPlain();
          nodes.push(
            <strong key={`${keyPrefix}-b-${tokenIdx++}`}>
              {renderInline(text.slice(i + 2, closeIdx), depth + 1, `${keyPrefix}-bl-${tokenIdx}`, allowLinks)}
            </strong>,
          );
          i = closeIdx + 2;
          continue;
        }
      }
    }

    // 10. Italic *text* or _text_ (word-boundary safe for _ so snake_case stays intact)
    if (ch === "*" || ch === "_") {
      const needsBoundary = ch === "_";
      if ((!needsBoundary || !isWordChar(text[i - 1])) && text[i + 1] && !/\s/.test(text[i + 1]!) && text[i + 1] !== ch) {
        const closeIdx = findClosingDelimiter(text, i + 1, ch, needsBoundary);
        if (closeIdx !== -1) {
          flushPlain();
          nodes.push(
            <em key={`${keyPrefix}-i-${tokenIdx++}`}>
              {renderInline(text.slice(i + 1, closeIdx), depth + 1, `${keyPrefix}-il-${tokenIdx}`, allowLinks)}
            </em>,
          );
          i = closeIdx + 1;
          continue;
        }
      }
    }

    plainBuffer += ch;
    i += 1;
  }

  flushPlain();
  return nodes;
}

function renderLinesWithBreaks(lines: readonly string[], keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) out.push(<br key={`${keyPrefix}-br-${i}`} />);
    out.push(
      <Fragment key={`${keyPrefix}-l-${i}`}>
        {renderInline(lines[i]!, 0, `${keyPrefix}-in-${i}`)}
      </Fragment>,
    );
  }
  return out;
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === "undefined" || !document.body) return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  try {
    textarea.focus();
    textarea.select();
    return typeof document.execCommand === "function" && document.execCommand("copy");
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}

function IconWrap() {
  return (
    <svg
      width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
      focusable={false} className="hitch-icon" style={{ strokeWidth: 1.35 }}
    >
      <path d="M3 5h18M3 11h14a4 4 0 0 1 0 8h-4m3-3-3 3 3 3M3 17h5" />
    </svg>
  );
}

type CodeBlockViewProps = {
  language: string;
  code: string;
  unclosed: boolean;
};

const CodeBlockView = memo(function CodeBlockView({ language, code, unclosed }: CodeBlockViewProps) {
  const [wrapped, setWrapped] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{ status: "copied" | "failed"; code: string } | null>(null);
  const mountedRef = useRef(true);
  const copySeqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevCodeRef = useRef(code);

  const clearCopyTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      copySeqRef.current += 1;
      clearCopyTimer();
    };
  }, [clearCopyTimer]);

  useLayoutEffect(() => {
    if (prevCodeRef.current === code) return;
    prevCodeRef.current = code;
    copySeqRef.current += 1;
    clearCopyTimer();
    setCopyFeedback(null);
  }, [code, clearCopyTimer]);

  const scheduleReset = useCallback(
    (reqSeq: number) => {
      clearCopyTimer();
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (!mountedRef.current || copySeqRef.current !== reqSeq) return;
        setCopyFeedback(null);
      }, COPY_FEEDBACK_MS);
    },
    [clearCopyTimer],
  );

  const handleCopy = useCallback(() => {
    const reqSeq = ++copySeqRef.current;
    clearCopyTimer();

    const isCurrent = () => mountedRef.current && copySeqRef.current === reqSeq;
    const finish = (ok: boolean) => {
      if (!isCurrent()) return;
      setCopyFeedback({ status: ok ? "copied" : "failed", code });
      scheduleReset(reqSeq);
    };

    const clipboard = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clipboard && typeof clipboard.writeText === "function") {
      void clipboard.writeText(code).then(
        () => {
          if (!isCurrent()) return;
          finish(true);
        },
        () => {
          if (!isCurrent()) return;
          finish(fallbackCopyText(code));
        },
      );
      return;
    }
    finish(fallbackCopyText(code));
  }, [code, clearCopyTimer, scheduleReset]);

  const tokens = useMemo(() => tokenizeCode(code, language), [code, language]);
  const copyState = copyFeedback && copyFeedback.code === code ? copyFeedback.status : "idle";
  const copyLabel =
    copyState === "copied" ? "已复制代码" : copyState === "failed" ? "复制代码失败" : "复制代码";
  const CopyIcon = copyState === "copied" ? IconCheck : copyState === "failed" ? IconAlertTriangle : IconCopy;
  const actions = (
    <div className={language ? "md-code-actions" : "md-code-floating-actions"}>
      <Button
        type="button"
        className={`md-code-wrap${wrapped ? " is-active" : ""}`}
        aria-pressed={wrapped}
        aria-label="切换自动折行"
        title={wrapped ? "关闭自动折行" : "开启自动折行"}
        onClick={() => setWrapped(value => !value)}
      >
        <IconWrap />
      </Button>
      <Button
        type="button"
        className={copyState === "copied" ? "md-code-copy is-copied" : "md-code-copy"}
        aria-label={copyLabel}
        title={copyLabel}
        onClick={handleCopy}
      >
        <CopyIcon size={13} />
      </Button>
    </div>
  );

  return (
    <div
      className={`md-code-block${wrapped ? " is-wrapped" : ""}${language ? "" : " is-langless"}`}
      data-language={language || "text"}
      data-streaming={unclosed ? "true" : undefined}
    >
      {language ? (
        <div className="md-code-header">
          <span className="md-code-lang">{language}</span>
          {actions}
        </div>
      ) : actions}
      <pre className="md-code-pre">
        <code className={language ? `md-code language-${language}` : "md-code"}>
          {tokens.map((tok, idx) =>
            tok.kind === "plain" ? (
              <Fragment key={idx}>{tok.value}</Fragment>
            ) : (
              <span key={idx} className={`md-tok-${tok.kind}`}>
                {tok.value}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
});

function renderBlocks(blocks: readonly MarkdownBlock[], keyPrefix: string): ReactNode[] {
  return blocks.map((block, idx) => {
    const key = `${keyPrefix}-${idx}`;
    switch (block.kind) {
      case "heading": {
        const children = renderInline(block.text, 0, `${key}-h`);
        if (block.level === 1) return <h1 key={key} className="md-h1">{children}</h1>;
        if (block.level === 2) return <h2 key={key} className="md-h2">{children}</h2>;
        if (block.level === 3) return <h3 key={key} className="md-h3">{children}</h3>;
        return <h4 key={key} className="md-h4">{children}</h4>;
      }
      case "paragraph":
        return (
          <p key={key} className="md-p">
            {renderLinesWithBreaks(block.lines, `${key}-p`)}
          </p>
        );
      case "code":
        return (
          <CodeBlockView
            key={key}
            language={block.language}
            code={block.code}
            unclosed={block.unclosed}
          />
        );
      case "blockquote":
        return (
          <blockquote key={key} className="md-blockquote">
            {renderBlocks(block.blocks, `${key}-bq`)}
          </blockquote>
        );
      case "hr":
        return <hr key={key} className="md-hr" />;
      case "list": {
        const listItems = block.items.map((item, itemIdx) => {
          const itemKey = `${key}-li-${itemIdx}`;
          const isTask = typeof item.checked === "boolean";
          return (
            <li key={itemKey} className={isTask ? "md-task-item" : undefined}>
              {isTask ? (
                <label className="md-task-label">
                  <input
                    type="checkbox"
                    className="md-task-checkbox"
                    checked={item.checked}
                    disabled
                    readOnly
                  />
                  <span>{renderLinesWithBreaks(item.text.split("\n"), `${itemKey}-t`)}</span>
                </label>
              ) : (
                renderLinesWithBreaks(item.text.split("\n"), `${itemKey}-t`)
              )}
              {item.children.length > 0 && renderBlocks(item.children, `${itemKey}-ch`)}
            </li>
          );
        });
        if (block.ordered) {
          return (
            <ol key={key} className="md-list md-ol" start={block.start !== 1 ? block.start : undefined}>
              {listItems}
            </ol>
          );
        }
        return (
          <ul key={key} className="md-list md-ul">
            {listItems}
          </ul>
        );
      }
      case "table":
        return (
          <div key={key} className="md-table-wrap">
            <table className="md-table">
              <thead>
                <tr>
                  {block.headers.map((header, colIdx) => (
                    <th
                      key={`${key}-th-${colIdx}`}
                      style={block.alignments[colIdx] ? { textAlign: block.alignments[colIdx]! } : undefined}
                    >
                      {renderInline(header, 0, `${key}-thi-${colIdx}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rowIdx) => (
                  <tr key={`${key}-tr-${rowIdx}`}>
                    {row.map((cell, colIdx) => (
                      <td
                        key={`${key}-td-${rowIdx}-${colIdx}`}
                        style={block.alignments[colIdx] ? { textAlign: block.alignments[colIdx]! } : undefined}
                      >
                        {renderInline(cell, 0, `${key}-tdi-${rowIdx}-${colIdx}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  });
}

export type MarkdownContentProps = {
  content: string;
  className?: string;
  streaming?: boolean;
  /** @internal Test-only hook invoked only when markdown AST is parsed. */
  __onParseForTest?: (parseKey?: string) => void;
  /** @internal Test-only identifier passed to __onParseForTest. */
  __parseKeyForTest?: string;
};

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className,
  streaming = false,
  __onParseForTest,
  __parseKeyForTest,
}: MarkdownContentProps) {
  const onParseRef = useRef(__onParseForTest);
  onParseRef.current = __onParseForTest;
  const parseKeyRef = useRef(__parseKeyForTest);
  parseKeyRef.current = __parseKeyForTest;

  const blocks = useMemo(() => {
    onParseRef.current?.(parseKeyRef.current);
    return parseMarkdownBlocks(content, { streaming });
  }, [content, streaming]);

  const combinedClass = className ? `${className} markdown-body` : "markdown-body";
  return <div className={combinedClass}>{renderBlocks(blocks, "md")}</div>;
});

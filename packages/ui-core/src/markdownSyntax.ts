export type SyntaxTokenKind =
  | "plain"
  | "comment"
  | "string"
  | "keyword"
  | "type"
  | "number"
  | "property"
  | "macro"
  | "diff-add"
  | "diff-del";

export type SyntaxToken = {
  kind: SyntaxTokenKind;
  value: string;
};

type CanonicalLang =
  | "rust"
  | "typescript"
  | "javascript"
  | "json"
  | "bash"
  | "python"
  | "sql"
  | "css"
  | "diff"
  | "config"
  | "plain";

const MAX_HIGHLIGHT_CHARS = 200_000;

const RUST_KEYWORDS = new Set([
  "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
  "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop",
  "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self",
  "static", "struct", "super", "trait", "true", "type", "unsafe", "use",
  "where", "while",
]);

const RUST_TYPES = new Set([
  "bool", "char", "str", "u8", "u16", "u32", "u64", "u128", "usize",
  "i8", "i16", "i32", "i64", "i128", "isize", "f32", "f64",
  "String", "Vec", "Option", "Result", "Box", "Arc", "Rc", "HashMap",
  "HashSet", "BTreeMap", "BTreeSet", "Path", "PathBuf", "Pin", "Future",
]);

const TS_KEYWORDS = new Set([
  "abstract", "as", "async", "await", "break", "case", "catch", "class",
  "const", "continue", "debugger", "declare", "default", "delete", "do",
  "else", "enum", "export", "extends", "false", "finally", "for", "from",
  "function", "get", "if", "implements", "import", "in", "infer", "instanceof",
  "interface", "is", "keyof", "let", "namespace", "new", "null", "of",
  "override", "private", "protected", "public", "readonly", "return",
  "satisfies", "set", "static", "super", "switch", "this", "throw", "true",
  "try", "type", "typeof", "undefined", "var", "void", "while", "with", "yield",
]);

const TS_TYPES = new Set([
  "any", "bigint", "boolean", "never", "number", "object", "string", "symbol",
  "unknown", "Array", "Map", "Set", "Promise", "Record", "Partial", "Required",
  "Readonly", "Pick", "Omit", "Exclude", "Extract", "ReturnType", "Error",
  "Date", "RegExp", "URL", "HTMLElement", "ReactNode",
]);

const PYTHON_KEYWORDS = new Set([
  "and", "as", "assert", "async", "await", "break", "case", "class", "continue",
  "def", "del", "elif", "else", "except", "False", "finally", "for", "from",
  "global", "if", "import", "in", "is", "lambda", "match", "None", "nonlocal",
  "not", "or", "pass", "raise", "return", "True", "try", "while", "with", "yield",
]);

const PYTHON_TYPES = new Set([
  "int", "float", "str", "bool", "list", "dict", "set", "tuple", "bytes",
  "object", "Any", "Optional", "Union", "Sequence", "Mapping", "Callable",
]);

const BASH_KEYWORDS = new Set([
  "if", "then", "else", "elif", "fi", "for", "do", "done", "while", "until",
  "case", "esac", "in", "function", "return", "local", "export", "set", "unset",
  "readonly", "true", "false", "exit", "trap", "break", "continue", "source",
  "param", "foreach", "try", "catch", "finally",
]);

const SQL_KEYWORDS = new Set([
  "ADD", "ALL", "ALTER", "AND", "AS", "ASC", "BEGIN", "BETWEEN", "BY", "CASE",
  "CHECK", "COLUMN", "COMMIT", "CONFLICT", "CONSTRAINT", "CREATE", "DEFAULT",
  "DELETE", "DESC", "DISTINCT", "DO", "DROP", "ELSE", "END", "EXISTS", "FALSE",
  "FOREIGN", "FROM", "FULL", "GROUP", "HAVING", "IF", "IN", "INDEX", "INNER",
  "INSERT", "INTO", "IS", "JOIN", "KEY", "LEFT", "LIKE", "LIMIT", "NOT",
  "NOTHING", "NULL", "OFFSET", "ON", "OR", "ORDER", "OUTER", "PRAGMA", "PRIMARY",
  "REFERENCES", "RETURNING", "RIGHT", "ROLLBACK", "SELECT", "SET", "TABLE",
  "THEN", "TRANSACTION", "TRUE", "UNION", "UNIQUE", "UPDATE", "VALUES", "VIEW",
  "WHEN", "WHERE", "WITH",
]);

const SQL_TYPES = new Set([
  "BIGINT", "BLOB", "BOOL", "BOOLEAN", "CHAR", "DATE", "DATETIME", "DECIMAL",
  "DOUBLE", "FLOAT", "INT", "INTEGER", "JSON", "JSONB", "NUMERIC", "REAL",
  "SMALLINT", "TEXT", "TIMESTAMP", "UUID", "VARCHAR",
]);

const CSS_KEYWORDS = new Set([
  "auto", "calc", "clamp", "color-mix", "flex", "grid", "important", "inherit",
  "initial", "inline", "inline-flex", "max", "min", "none", "nowrap", "rgb",
  "rgba", "solid", "transparent", "unset", "var", "wrap",
]);

export function normalizeCodeLanguage(raw: string): CanonicalLang {
  const key = raw.trim().toLowerCase();
  if (!key) return "plain";
  switch (key) {
    case "rs":
    case "rust":
      return "rust";
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
    case "typescript":
      return "typescript";
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
    case "javascript":
      return "javascript";
    case "json":
    case "jsonc":
    case "json5":
      return "json";
    case "sh":
    case "bash":
    case "zsh":
    case "shell":
    case "console":
    case "pwsh":
    case "powershell":
    case "ps1":
      return "bash";
    case "py":
    case "python":
      return "python";
    case "sql":
    case "sqlite":
    case "postgres":
    case "postgresql":
      return "sql";
    case "css":
    case "scss":
      return "css";
    case "diff":
    case "patch":
      return "diff";
    case "toml":
    case "yaml":
    case "yml":
    case "ini":
      return "config";
    default:
      return "plain";
  }
}

function isIdentStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
}

function isIdentPart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    (c >= 48 && c <= 57) ||
    c === 95 ||
    c === 36
  );
}

function isDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return c >= 48 && c <= 57;
}

function isHexDigit(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
}

function isPascalCase(word: string): boolean {
  if (word.length < 2) return false;
  const first = word.charCodeAt(0);
  if (first < 65 || first > 90) return false;
  for (let i = 1; i < word.length; i += 1) {
    const c = word.charCodeAt(i);
    if (c >= 97 && c <= 122) return true;
  }
  return false;
}

function pushToken(out: SyntaxToken[], kind: SyntaxTokenKind, value: string) {
  if (!value) return;
  const last = out.at(-1);
  if (last && last.kind === kind) {
    last.value += value;
  } else {
    out.push({ kind, value });
  }
}

function scanQuotedString(code: string, start: number, quote: string, multiline: boolean): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "\\" && quote !== "`") {
      i += 2;
      continue;
    }
    if (ch === "\\" && quote === "`") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    if (!multiline && ch === "\n") return i;
    i += 1;
  }
  return code.length;
}

function scanNumber(code: string, start: number): number {
  let i = start;
  if (code[i] === "0" && (code[i + 1] === "x" || code[i + 1] === "X")) {
    i += 2;
    while (i < code.length && (isHexDigit(code[i]!) || code[i] === "_")) i += 1;
    return i;
  }
  if (code[i] === "0" && (code[i + 1] === "b" || code[i + 1] === "B" || code[i + 1] === "o" || code[i + 1] === "O")) {
    i += 2;
    while (i < code.length && (isDigit(code[i]!) || code[i] === "_")) i += 1;
    return i;
  }
  while (i < code.length && (isDigit(code[i]!) || code[i] === "_")) i += 1;
  if (code[i] === "." && i + 1 < code.length && isDigit(code[i + 1]!)) {
    i += 1;
    while (i < code.length && (isDigit(code[i]!) || code[i] === "_")) i += 1;
  }
  if ((code[i] === "e" || code[i] === "E") && i + 1 < code.length) {
    let j = i + 1;
    if (code[j] === "+" || code[j] === "-") j += 1;
    if (j < code.length && isDigit(code[j]!)) {
      i = j;
      while (i < code.length && (isDigit(code[i]!) || code[i] === "_")) i += 1;
    }
  }
  // Optional numeric suffix like u64, usize, f32, n
  if (i < code.length && /[a-zA-Z]/.test(code[i]!)) {
    const suffixStart = i;
    while (i < code.length && isIdentPart(code[i]!)) i += 1;
    const suffix = code.slice(suffixStart, i);
    if (!/^(?:[iu](?:8|16|32|64|128|size)|f(?:32|64)|n|px|rem|em|vh|vw|dvh|ms|s|deg|ch)$/.test(suffix)) {
      i = suffixStart;
    }
  }
  return i;
}

function tokenizeDiff(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  const lines = code.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!;
    const suffix = idx < lines.length - 1 ? "\n" : "";
    if (line.startsWith("@@")) {
      pushToken(out, "type", line + suffix);
    } else if (
      line.startsWith("+++") ||
      line.startsWith("---") ||
      line.startsWith("diff --git") ||
      line.startsWith("index ")
    ) {
      pushToken(out, "comment", line + suffix);
    } else if (line.startsWith("+")) {
      pushToken(out, "diff-add", line + suffix);
    } else if (line.startsWith("-")) {
      pushToken(out, "diff-del", line + suffix);
    } else {
      pushToken(out, "plain", line + suffix);
    }
  }
  return out;
}

function tokenizeJson(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      const next = end === -1 ? code.length : end;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      continue;
    }
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const next = end === -1 ? code.length : end + 2;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      continue;
    }
    if (ch === '"') {
      const end = scanQuotedString(code, i, '"', false);
      let look = end;
      while (look < code.length && (code[look] === " " || code[look] === "\t")) look += 1;
      const isKey = code[look] === ":";
      pushToken(out, isKey ? "property" : "string", code.slice(i, end));
      i = end;
      continue;
    }
    if ((ch === "-" && i + 1 < code.length && isDigit(code[i + 1]!)) || isDigit(ch)) {
      const numStart = ch === "-" ? i + 1 : i;
      const end = scanNumber(code, numStart);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentPart(code[end]!)) end += 1;
      const word = code.slice(i, end);
      pushToken(out, word === "true" || word === "false" || word === "null" ? "keyword" : "plain", word);
      i = end;
      continue;
    }
    pushToken(out, "plain", ch);
    i += 1;
  }
  return out;
}

function tokenizeCss(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      const next = end === -1 ? code.length : end + 2;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuotedString(code, i, ch, false);
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "@" && i + 1 < code.length && /[a-zA-Z-]/.test(code[i + 1]!)) {
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_-]/.test(code[end]!)) end += 1;
      pushToken(out, "keyword", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "-" && code[i + 1] === "-" && i + 2 < code.length && /[a-zA-Z0-9_-]/.test(code[i + 2]!)) {
      let end = i + 2;
      while (end < code.length && /[a-zA-Z0-9_-]/.test(code[end]!)) end += 1;
      pushToken(out, "property", code.slice(i, end));
      i = end;
      continue;
    }
    if (ch === "#" && i + 1 < code.length && isHexDigit(code[i + 1]!)) {
      let end = i + 1;
      while (end < code.length && isHexDigit(code[end]!)) end += 1;
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }
    if (isDigit(ch)) {
      let end = scanNumber(code, i);
      if (code[end] === "%") end += 1;
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }
    if (/[a-zA-Z]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_-]/.test(code[end]!)) end += 1;
      const word = code.slice(i, end);
      let look = end;
      while (look < code.length && (code[look] === " " || code[look] === "\t")) look += 1;
      if (code[look] === ":" && code[look + 1] !== ":") {
        pushToken(out, "property", word);
      } else if (CSS_KEYWORDS.has(word)) {
        pushToken(out, "keyword", word);
      } else {
        pushToken(out, "plain", word);
      }
      i = end;
      continue;
    }
    pushToken(out, "plain", ch);
    i += 1;
  }
  return out;
}

function tokenizeConfig(code: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  let lineStart = true;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "\n") {
      pushToken(out, "plain", ch);
      lineStart = true;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      pushToken(out, "plain", ch);
      i += 1;
      continue;
    }
    if (ch === "#") {
      const end = code.indexOf("\n", i);
      const next = end === -1 ? code.length : end;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      lineStart = false;
      continue;
    }
    if (lineStart && ch === "[") {
      const end = code.indexOf("]", i);
      if (end !== -1 && code.indexOf("\n", i) > end) {
        pushToken(out, "type", code.slice(i, end + 1));
        i = end + 1;
        lineStart = false;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const end = scanQuotedString(code, i, ch, false);
      pushToken(out, "string", code.slice(i, end));
      i = end;
      lineStart = false;
      continue;
    }
    if (lineStart && /[a-zA-Z0-9_.-]/.test(ch)) {
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_.-]/.test(code[end]!)) end += 1;
      let look = end;
      while (look < code.length && (code[look] === " " || code[look] === "\t")) look += 1;
      if (code[look] === "=" || code[look] === ":") {
        pushToken(out, "property", code.slice(i, end));
        i = end;
        lineStart = false;
        continue;
      }
    }
    if (isDigit(ch)) {
      const end = scanNumber(code, i);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      lineStart = false;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentPart(code[end]!)) end += 1;
      const word = code.slice(i, end);
      pushToken(out, word === "true" || word === "false" || word === "null" ? "keyword" : "plain", word);
      i = end;
      lineStart = false;
      continue;
    }
    pushToken(out, "plain", ch);
    lineStart = false;
    i += 1;
  }
  return out;
}

function tokenizeProcedural(code: string, lang: Exclude<CanonicalLang, "json" | "css" | "diff" | "config" | "plain">): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;

  while (i < code.length) {
    const ch = code[i]!;

    // Line comments
    if (
      (lang === "rust" || lang === "typescript" || lang === "javascript") &&
      ch === "/" &&
      code[i + 1] === "/"
    ) {
      const end = code.indexOf("\n", i);
      const next = end === -1 ? code.length : end;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      continue;
    }
    if ((lang === "python" || lang === "bash") && ch === "#") {
      const end = code.indexOf("\n", i);
      const next = end === -1 ? code.length : end;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      continue;
    }
    if (lang === "sql" && ch === "-" && code[i + 1] === "-") {
      const end = code.indexOf("\n", i);
      const next = end === -1 ? code.length : end;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      continue;
    }

    // Block comments
    if (
      (lang === "rust" || lang === "typescript" || lang === "javascript" || lang === "sql") &&
      ch === "/" &&
      code[i + 1] === "*"
    ) {
      const end = code.indexOf("*/", i + 2);
      const next = end === -1 ? code.length : end + 2;
      pushToken(out, "comment", code.slice(i, next));
      i = next;
      continue;
    }

    // Rust attributes #[...] / #![...]
    if (lang === "rust" && ch === "#" && (code[i + 1] === "[" || (code[i + 1] === "!" && code[i + 2] === "["))) {
      const close = code.indexOf("]", i);
      const nl = code.indexOf("\n", i);
      if (close !== -1 && (nl === -1 || close < nl)) {
        pushToken(out, "macro", code.slice(i, close + 1));
        i = close + 1;
        continue;
      }
    }

    // Rust raw strings r#"..."#
    if (lang === "rust" && ch === "r" && (code[i + 1] === "#" || code[i + 1] === '"')) {
      let hashes = 0;
      let j = i + 1;
      while (code[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (code[j] === '"') {
        const closing = '"' + "#".repeat(hashes);
        const end = code.indexOf(closing, j + 1);
        const next = end === -1 ? code.length : end + closing.length;
        pushToken(out, "string", code.slice(i, next));
        i = next;
        continue;
      }
    }

    // Python triple-quoted strings
    if (lang === "python" && ((ch === '"' && code.slice(i, i + 3) === '"""') || (ch === "'" && code.slice(i, i + 3) === "'''"))) {
      const delim = code.slice(i, i + 3);
      const end = code.indexOf(delim, i + 3);
      const next = end === -1 ? code.length : end + 3;
      pushToken(out, "string", code.slice(i, next));
      i = next;
      continue;
    }

    // Strings
    if (ch === '"' || (ch === "'" && lang !== "rust") || (ch === "`" && (lang === "typescript" || lang === "javascript"))) {
      const end = scanQuotedString(code, i, ch, ch === "`");
      pushToken(out, "string", code.slice(i, end));
      i = end;
      continue;
    }

    // Rust char literal vs lifetime
    if (lang === "rust" && ch === "'") {
      // Char literal like 'a' or '\n'
      if (code[i + 1] === "\\" && code[i + 3] === "'") {
        pushToken(out, "string", code.slice(i, i + 4));
        i += 4;
        continue;
      }
      if (code[i + 1] && code[i + 1] !== "'" && code[i + 2] === "'") {
        pushToken(out, "string", code.slice(i, i + 3));
        i += 3;
        continue;
      }
      // Lifetime like 'a or 'static
      if (code[i + 1] && isIdentStart(code[i + 1]!)) {
        let end = i + 2;
        while (end < code.length && isIdentPart(code[end]!)) end += 1;
        pushToken(out, "type", code.slice(i, end));
        i = end;
        continue;
      }
    }

    // Python decorator @decorator
    if (lang === "python" && ch === "@" && i + 1 < code.length && isIdentStart(code[i + 1]!)) {
      let end = i + 2;
      while (end < code.length && (isIdentPart(code[end]!) || code[end] === ".")) end += 1;
      pushToken(out, "macro", code.slice(i, end));
      i = end;
      continue;
    }

    // Bash variables $VAR / ${VAR}
    if (lang === "bash" && ch === "$") {
      if (code[i + 1] === "{") {
        const close = code.indexOf("}", i + 2);
        const next = close === -1 ? code.length : close + 1;
        pushToken(out, "property", code.slice(i, next));
        i = next;
        continue;
      }
      if (i + 1 < code.length && /[A-Za-z0-9_?@#*]/.test(code[i + 1]!)) {
        let end = i + 2;
        while (end < code.length && /[A-Za-z0-9_:]/.test(code[end]!)) end += 1;
        pushToken(out, "property", code.slice(i, end));
        i = end;
        continue;
      }
    }

    // Bash flags (--flag / -x) preceded by whitespace
    if (
      lang === "bash" &&
      ch === "-" &&
      (i === 0 || code[i - 1] === " " || code[i - 1] === "\t") &&
      i + 1 < code.length &&
      /[a-zA-Z-]/.test(code[i + 1]!)
    ) {
      let end = i + 1;
      while (end < code.length && /[a-zA-Z0-9_-]/.test(code[end]!)) end += 1;
      pushToken(out, "type", code.slice(i, end));
      i = end;
      continue;
    }

    // Numbers (only if not part of an identifier)
    if (isDigit(ch) && (i === 0 || !isIdentPart(code[i - 1]!))) {
      const end = scanNumber(code, i);
      pushToken(out, "number", code.slice(i, end));
      i = end;
      continue;
    }

    // Identifiers, keywords, types, Rust macros
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < code.length && isIdentPart(code[end]!)) end += 1;
      const word = code.slice(i, end);

      if (lang === "rust") {
        if (code[end] === "!") {
          pushToken(out, "macro", word + "!");
          i = end + 1;
          continue;
        }
        if (RUST_KEYWORDS.has(word)) {
          pushToken(out, "keyword", word);
        } else if (RUST_TYPES.has(word) || isPascalCase(word)) {
          pushToken(out, "type", word);
        } else {
          pushToken(out, "plain", word);
        }
      } else if (lang === "typescript" || lang === "javascript") {
        if (TS_KEYWORDS.has(word)) {
          pushToken(out, "keyword", word);
        } else if (TS_TYPES.has(word) || isPascalCase(word)) {
          pushToken(out, "type", word);
        } else {
          pushToken(out, "plain", word);
        }
      } else if (lang === "python") {
        if (PYTHON_KEYWORDS.has(word)) {
          pushToken(out, "keyword", word);
        } else if (PYTHON_TYPES.has(word) || isPascalCase(word)) {
          pushToken(out, "type", word);
        } else {
          pushToken(out, "plain", word);
        }
      } else if (lang === "bash") {
        if (BASH_KEYWORDS.has(word)) {
          pushToken(out, "keyword", word);
        } else {
          pushToken(out, "plain", word);
        }
      } else if (lang === "sql") {
        const upper = word.toUpperCase();
        if (SQL_KEYWORDS.has(upper)) {
          pushToken(out, "keyword", word);
        } else if (SQL_TYPES.has(upper)) {
          pushToken(out, "type", word);
        } else {
          pushToken(out, "plain", word);
        }
      }

      i = end;
      continue;
    }

    pushToken(out, "plain", ch);
    i += 1;
  }

  return out;
}

export function tokenizeCode(code: string, rawLanguage: string): SyntaxToken[] {
  if (!code) return [];
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: "plain", value: code }];
  }
  const lang = normalizeCodeLanguage(rawLanguage);
  switch (lang) {
    case "diff":
      return tokenizeDiff(code);
    case "json":
      return tokenizeJson(code);
    case "css":
      return tokenizeCss(code);
    case "config":
      return tokenizeConfig(code);
    case "plain":
      return [{ kind: "plain", value: code }];
    default:
      return tokenizeProcedural(code, lang);
  }
}

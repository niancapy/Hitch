use regex::Regex;
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Arc, LazyLock, RwLock};

const MASK: &str = "[REDACTED]";
const AWS_KEY: &str = r"AKIA[A-Z0-9]{16}";
const PRIVATE_KEY: &str =
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----";
const BEARER: &str = r"(?i:\bBearer)[ \t]+[A-Za-z0-9._~+/-]{8,}=*";
static CREDENTIALS: LazyLock<[Regex; 7]> = LazyLock::new(|| {
    [
        r"(?-u:\b)sk-[A-Za-z0-9_-]{8,}",
        r"AIza[A-Za-z0-9_-]{16,}",
        r"(?:gh[pous]_|github_pat_)[A-Za-z0-9_]{8,}",
        AWS_KEY,
        r"xox[baprs]-[A-Za-z0-9-]{8,}",
        PRIVATE_KEY,
        BEARER,
    ]
    .map(|pattern| Regex::new(pattern).unwrap())
});

// End-anchored prefixes of CREDENTIALS. Variable-length tokens can still grow
// after their first match, including the padding of a Bearer token.
static CREDENTIAL_TAIL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?:",
        r"(?-u:\b)(?:s|sk|sk-[A-Za-z0-9_-]*)",
        r"|A|AI|AIz|AIza[A-Za-z0-9_-]*|AK|AKI|AKIA[A-Z0-9]{0,15}",
        r"|g|gh|gh[pous]|gi|git|gith|githu|github|github_|github_p|github_pa|github_pat",
        r"|(?:gh[pous]_|github_pat_)[A-Za-z0-9_]*",
        r"|x|xo|xox|xox[baprs]|xox[baprs]-[A-Za-z0-9-]*",
        r"|(?i:\b(?:b|be|bea|bear|beare|bearer(?:[ \t]+(?:[A-Za-z0-9._~+/-]*|[A-Za-z0-9._~+/-]{8,}=+))?))",
        r"|-{1,5}|-----B|-----BE|-----BEG|-----BEGI|-----BEGIN",
        r"|-----BEGIN [A-Z ]*(?:PRIVATE KEY(?:-{1,4}|-----[\s\S]*))?",
        r")\z",
    ))
    .unwrap()
});

/// One logical delta stream. Keep one preceding character for regex word boundaries.
#[derive(Default)]
pub struct StreamingRedactor {
    pending: String,
    context_len: usize,
    // Bytes already represented by a mask, retained to recognize continuations.
    masked: usize,
}

impl StreamingRedactor {
    pub fn push(&mut self, chunk: &str, redactor: &SecretRedactor) -> String {
        self.pending.push_str(chunk);
        let (output, consumed, masked) =
            redactor.redact_prefix(&self.pending, self.context_len, self.masked, true);
        self.context_len = self.pending[..consumed]
            .chars()
            .next_back()
            .map_or(0, char::len_utf8);
        let discard = consumed - self.context_len;
        self.pending.drain(..discard);
        self.masked = masked.saturating_sub(discard);
        output
    }

    pub fn has_pending(&self) -> bool {
        self.pending.len() > self.context_len
    }

    pub fn flush(&mut self, redactor: &SecretRedactor) -> String {
        let stream = std::mem::take(self);
        if stream.pending.len() == stream.context_len {
            return String::new();
        }
        redactor
            .redact_prefix(&stream.pending, stream.context_len, stream.masked, false)
            .0
    }
}

/// Clones share the same live set of literals, including after Storage::open.
#[derive(Clone, Default)]
pub struct SecretRedactor {
    literals: Arc<RwLock<BTreeSet<String>>>,
}

impl SecretRedactor {
    pub fn register_secret(&self, secret: &str) {
        if !secret.is_empty() {
            self.literals.write().unwrap().insert(secret.to_owned());
        }
    }

    /// Read regular files directly under the workspace, without shell expansion.
    pub fn load_workspace_env_files(&self, workspace_root: &Path) -> io::Result<()> {
        for entry in fs::read_dir(workspace_root)? {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !name.starts_with(".env")
                || matches!(
                    name.as_ref(),
                    ".env.example" | ".env.sample" | ".env.template"
                )
                || !entry.file_type()?.is_file()
            {
                continue;
            }
            for line in fs::read_to_string(entry.path())?.lines() {
                if let Some(secret) = env_secret(line) {
                    self.register_secret(secret);
                }
            }
        }
        Ok(())
    }

    pub(crate) fn sensitive_identifier(&self, id: &str) -> bool {
        // A short literal can overlap a generated UUID. Still reject an exact secret.
        static UUID_V4: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
                .unwrap()
        });
        if UUID_V4.is_match(id) {
            return self.literals.read().unwrap().contains(id);
        }
        self.redact_str(id) != id
    }

    pub fn redact_str(&self, input: &str) -> String {
        self.redact_prefix(input, 0, 0, false).0
    }

    /// Agent diagnostics may echo credentials that were never registered with the daemon.
    pub fn redact_credentials(&self, input: &str) -> String {
        static INLINE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r"(?i)\b(?:[a-z0-9]+[_-])*(?:",
                r"(?:api|route|routing|relay|access|auth|signing|private)[\s_-]?key",
                r"|(?:(?:routing|access|refresh|auth|session|bearer)[\s_-]?)?token",
                r#"|(?:client[\s_-]?)?secret|password|passwd|authorization)["']?\s*[:=]\s*"#,
                r#"(?:"[^"]*"|'[^']*'|(?:Bearer\s+)?[^\s,;}]+)"#,
                r"|\bBearer\s+[^\s,;]+|(?-u:\b)sk-[a-z0-9_-]+",
            ))
            .unwrap()
        });
        let redacted = self.redact_str(input);
        INLINE.replace_all(&redacted, MASK).into_owned()
    }

    pub fn redact_handoff(&self, input: &str) -> String {
        // A user's spelling can differ from the canonical workspace (symlinks, drives).
        static ABSOLUTE: LazyLock<Regex> = LazyLock::new(|| {
            Regex::new(concat!(
                r#"(^|[\s=:('"<>，。`\[\]])(?:[a-zA-Z]:[\\/]|[/\\]{2}|/)"#,
                r#"(?:[^\s"'<>]*[^\s"'<>`\]])?"#,
            ))
            .unwrap()
        });
        ABSOLUTE
            .replace_all(&self.redact_credentials(input), "$1[PATH]")
            .into_owned()
    }

    pub fn redact_diagnostic(&self, input: &str) -> String {
        self.redact_credentials(input)
            .chars()
            .take(512)
            .map(|c| if c.is_control() { ' ' } else { c })
            .collect()
    }

    // Return safe text, the first pending byte and the end of the last mask.
    fn redact_prefix(
        &self,
        input: &str,
        start: usize,
        masked: usize,
        streaming: bool,
    ) -> (String, usize, usize) {
        let mut matches = Vec::new();
        let mut after_pem = start;
        for pattern in CREDENTIALS.iter() {
            let mut from = start;
            while let Some(found) = pattern.find_at(input, from) {
                matches.push(found.range());
                if pattern.as_str() == PRIVATE_KEY {
                    after_pem = found.end();
                }
                // Only fixed-width keys and Bearer can overlap themselves and extend the match.
                from = match pattern.as_str() {
                    AWS_KEY | BEARER => found.start() + 1,
                    _ => found.end(),
                };
            }
        }
        let mut hold = if streaming {
            CREDENTIAL_TAIL
                .find_at(input, after_pem)
                .map_or(input.len(), |tail| tail.start())
        } else {
            input.len()
        };
        for secret in self.literals.read().unwrap().iter() {
            let mut from = start;
            while let Some(offset) = input[from..].find(secret) {
                let at = from + offset;
                matches.push(at..at + secret.len());
                from = at + secret.chars().next().unwrap().len_utf8();
            }
            if streaming {
                let earliest = start.max(input.len().saturating_sub(secret.len() - 1));
                if let Some(start) = (earliest..hold).find(|&start| {
                    input.is_char_boundary(start) && secret.starts_with(&input[start..])
                }) {
                    hold = start;
                }
            }
        }
        // A mask ending at the next match also covers that adjacent match.
        matches.sort_unstable_by_key(|range| range.start);
        let mut output = String::with_capacity(hold);
        let mut end = masked;
        for range in matches {
            if end == 0 || range.start > end {
                if range.start > hold {
                    break;
                }
                output.push_str(&input[start.max(end)..range.start]);
                output.push_str(MASK);
            }
            end = end.max(range.end);
        }
        let unmasked = start.max(end);
        if unmasked < hold {
            output.push_str(&input[unmasked..hold]);
        }
        (output, hold, end)
    }

    pub fn redact_json(&self, value: &Value) -> Value {
        match value {
            Value::String(text) => Value::String(self.redact_str(text)),
            Value::Number(number)
                if self.literals.read().unwrap().contains(&number.to_string()) =>
            {
                Value::String(MASK.into())
            }
            Value::Array(items) => {
                Value::Array(items.iter().map(|v| self.redact_json(v)).collect())
            }
            Value::Object(fields) => {
                let mut output = serde_json::Map::new();
                for (key, value) in fields {
                    let mut name = self.redact_str(key);
                    // Distinct secrets can redact to the same object key.
                    while output.contains_key(&name) {
                        name.push('_');
                    }
                    output.insert(name, self.redact_json(value));
                }
                Value::Object(output)
            }
            _ => value.clone(),
        }
    }
}

fn env_secret(line: &str) -> Option<&str> {
    let line = line.trim();
    if line.starts_with('#') {
        return None;
    }
    let (key, raw) = line
        .strip_prefix("export ")
        .unwrap_or(line)
        .split_once('=')?;
    let raw = raw.trim();
    let value = match raw.chars().next()? {
        quote @ ('\'' | '"') => raw[1..].split_once(quote)?.0,
        _ => raw
            .match_indices('#')
            .find(|(index, _)| raw[..*index].ends_with(char::is_whitespace))
            .map_or(raw, |(index, _)| raw[..index].trim_end()),
    };
    if value.is_empty()
        || matches!(
            value.to_ascii_lowercase().as_str(),
            "localhost"
                | "changeme"
                | "password"
                | "placeholder"
                | "undefined"
                | "your_api_key_here"
        )
    {
        return None;
    }
    static SENSITIVE_KEY: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)(?:^|[^\p{L}\p{N}])(?:KEY|APIKEY|TOKEN|SECRET|PASS|PASSWD|PASSWORD|PASSPHRASE|",
            r"PIN|AUTH|AUTHORIZATION|CREDENTIALS?|PRIVATE|DATABASE_URL)(?:$|[^\p{L}\p{N}])"
        ))
        .unwrap()
    });
    let numeric = value.bytes().all(|c| c.is_ascii_digit());
    if SENSITIVE_KEY.is_match(key) {
        return (!numeric || value.len() >= 4).then_some(value);
    }
    if value.chars().count() < 8 {
        return None;
    }
    let mixed =
        value.bytes().any(|c| c.is_ascii_alphabetic()) && value.bytes().any(|c| c.is_ascii_digit());
    let opaque = value.len() >= 16 && !value.contains(char::is_whitespace);
    (mixed || opaque || numeric).then_some(value)
}

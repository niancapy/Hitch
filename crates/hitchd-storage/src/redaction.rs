use regex::Regex;
use serde_json::Value;
use std::collections::BTreeSet;
use std::fs;
use std::io;
use std::path::Path;
use std::sync::{Arc, LazyLock, RwLock};

const MASK: &str = "[REDACTED]";
static CREDENTIAL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"(?-u:\b)sk-[A-Za-z0-9_-]{8,}",
        r"|AIza[A-Za-z0-9_-]{16,}",
        r"|(?:gh[pous]_|github_pat_)[A-Za-z0-9_]{8,}",
        r"|AKIA[A-Z0-9]{16}",
        r"|xox[baprs]-[A-Za-z0-9-]{8,}",
        r"|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----",
        r"|(?i:\bBearer)[ \t]+[A-Za-z0-9._~+/-]{8,}=*",
    ))
    .unwrap()
});

// End-anchored prefixes of CREDENTIAL. Variable-length tokens can still grow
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

/// One logical delta stream. Only a possible credential suffix survives a push.
#[derive(Default)]
pub struct StreamingRedactor {
    pending: String,
    // Bytes already represented by a mask, retained to recognize continuations.
    masked: usize,
}

impl StreamingRedactor {
    pub fn push(&mut self, chunk: &str, redactor: &SecretRedactor) -> String {
        self.pending.push_str(chunk);
        let (output, consumed, masked) = redactor.redact_prefix(&self.pending, self.masked, true);
        self.pending.drain(..consumed);
        self.masked = masked;
        output
    }

    pub fn flush(&mut self, redactor: &SecretRedactor) -> String {
        if self.pending.is_empty() {
            return String::new();
        }
        let Self { pending, masked } = std::mem::take(self);
        redactor.redact_prefix(&pending, masked, false).0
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
        self.redact_prefix(input, 0, false).0
    }

    // Return safe text, bytes to discard and the masked part of the retained suffix.
    fn redact_prefix(&self, input: &str, masked: usize, streaming: bool) -> (String, usize, usize) {
        let mut matches = Vec::new();
        let mut after_pem = 0;
        for found in CREDENTIAL.find_iter(input) {
            if found.as_str().starts_with("-----BEGIN ") {
                after_pem = found.end();
            }
            matches.push(found.range());
        }
        let mut hold = if streaming {
            CREDENTIAL_TAIL
                .find_at(input, after_pem)
                .map_or(input.len(), |tail| tail.start())
        } else {
            input.len()
        };
        for secret in self.literals.read().unwrap().iter() {
            for (start, _) in input.match_indices(secret) {
                matches.push(start..start + secret.len());
            }
            if streaming {
                let earliest = input.len().saturating_sub(secret.len() - 1);
                if let Some(start) = (earliest..hold).find(|&start| {
                    input.is_char_boundary(start) && secret.starts_with(&input[start..])
                }) {
                    hold = start;
                }
            }
        }
        // Merge overlapping credentials before replacing any part of them.
        matches.sort_unstable_by_key(|range| range.start);
        let mut output = String::with_capacity(hold);
        let mut end = masked;
        for range in matches {
            if range.start >= end {
                if range.start > hold {
                    break;
                }
                output.push_str(&input[end..range.start]);
                output.push_str(MASK);
            }
            end = end.max(range.end);
        }
        if end < hold {
            output.push_str(&input[end..hold]);
        }
        (output, hold, end.saturating_sub(hold))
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

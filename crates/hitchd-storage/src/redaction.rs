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
        let mut matches: Vec<_> = CREDENTIAL.find_iter(input).map(|m| m.range()).collect();
        for secret in self.literals.read().unwrap().iter() {
            for (start, _) in input.match_indices(secret) {
                matches.push(start..start + secret.len());
            }
        }
        // Merge overlapping credentials before replacing any part of them.
        matches.sort_unstable_by_key(|range| range.start);
        let mut output = String::with_capacity(input.len());
        let mut end = 0;
        for range in matches {
            if range.start >= end {
                output.push_str(&input[end..range.start]);
                output.push_str(MASK);
            }
            end = end.max(range.end);
        }
        output.push_str(&input[end..]);
        output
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

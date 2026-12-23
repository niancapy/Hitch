use regex::Regex;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, RwLock};
use std::time::SystemTime;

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

pub(crate) type EnvFingerprint = BTreeMap<PathBuf, (u64, SystemTime)>;

pub(crate) fn workspace_env_files(root: &Path) -> io::Result<EnvFingerprint> {
    let mut files = BTreeMap::new();
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.starts_with(".env")
            || matches!(
                name.as_ref(),
                ".env.example" | ".env.sample" | ".env.template"
            )
        {
            continue;
        }
        let metadata = entry.metadata()?;
        if metadata.is_file() {
            files.insert(entry.path(), (metadata.len(), metadata.modified()?));
        }
    }
    Ok(files)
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
        self.load_env_files(&workspace_env_files(workspace_root)?)
    }

    pub(crate) fn load_env_files(&self, files: &EnvFingerprint) -> io::Result<()> {
        for path in files.keys() {
            for line in fs::read_to_string(path)?.lines() {
                if let Some(secret) = env_secret(line) {
                    self.register_secret(secret);
                }
            }
        }
        Ok(())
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
    let key = key.trim().to_ascii_uppercase();
    let sensitive = [
        "KEY",
        "TOKEN",
        "SECRET",
        "PASS",
        "PIN",
        "AUTH",
        "CREDENTIAL",
        "PRIVATE",
        "DATABASE_URL",
    ]
    .iter()
    .any(|part| key.contains(part));
    if sensitive {
        return Some(value);
    }
    if value.chars().count() < 8 {
        return None;
    }
    let mixed =
        value.bytes().any(|c| c.is_ascii_alphabetic()) && value.bytes().any(|c| c.is_ascii_digit());
    let opaque = value.len() >= 16 && !value.contains(char::is_whitespace);
    let numeric = value.bytes().all(|c| c.is_ascii_digit());
    (mixed || opaque || numeric).then_some(value)
}

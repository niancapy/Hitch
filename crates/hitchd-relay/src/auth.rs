use crate::protocol::valid_token_hash;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::hmac;
use serde::{Deserialize, Serialize};
use std::time::{SystemTime, UNIX_EPOCH};
use subtle::ConstantTimeEq;

const AUDIENCE: &str = "hitch-relay";
const SKEW: u64 = 30;
const HEADER: &str = r#"{"alg":"HS256","typ":"JWT"}"#;

#[derive(Deserialize)]
struct Header {
    alg: String,
}

#[derive(Serialize, Deserialize)]
struct Claims {
    aud: String,
    sub: String,
    th: String,
    exp: u64,
    nbf: Option<u64>,
    iat: Option<u64>,
}

enum Method {
    Signed(hmac::Key),
    Shared(String),
}

pub struct Auth(Method);

impl Auth {
    pub fn new(secret: Option<String>, key: Option<String>) -> Result<Self, &'static str> {
        if let Some(secret) = secret {
            if secret.trim().is_empty() {
                return Err("empty RELAY_TOKEN_SECRET");
            }
            return Ok(Self(Method::Signed(hmac::Key::new(
                hmac::HMAC_SHA256,
                secret.as_bytes(),
            ))));
        }
        let key = key
            .filter(|k| !k.trim().is_empty())
            .ok_or("set RELAY_TOKEN_SECRET or RELAY_REGISTRATION_KEY")?;
        Ok(Self(Method::Shared(key)))
    }

    pub(crate) fn authenticate(&self, credential: &str, th: &str) -> Result<String, u16> {
        match &self.0 {
            Method::Shared(key) => {
                if bool::from(key.as_bytes().ct_eq(credential.as_bytes())) {
                    Ok("shared".into())
                } else {
                    Err(4003)
                }
            }
            Method::Signed(key) => {
                let now = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| 4401u16)?
                    .as_secs();
                verify(key, credential, th, now).ok_or(4401)
            }
        }
    }
}

fn verify(key: &hmac::Key, token: &str, th: &str, now: u64) -> Option<String> {
    let (input, signature) = token.rsplit_once('.')?;
    hmac::verify(key, input.as_bytes(), &B64.decode(signature).ok()?).ok()?;
    let (header, body) = input.split_once('.')?;
    let header: Header = serde_json::from_slice(&B64.decode(header).ok()?).ok()?;
    let claims: Claims = serde_json::from_slice(&B64.decode(body).ok()?).ok()?;
    if header.alg != "HS256"
        || claims.aud != AUDIENCE
        || claims.sub.trim().is_empty()
        || claims.th != th
        || claims.exp <= now.saturating_sub(SKEW)
        || [claims.iat, claims.nbf]
            .into_iter()
            .flatten()
            .any(|t| t > now.saturating_add(SKEW) || t >= claims.exp)
    {
        return None;
    }
    Some(claims.sub)
}

fn sign(key: &hmac::Key, header: &str, claims: &Claims) -> String {
    let input = format!(
        "{}.{}",
        B64.encode(header),
        B64.encode(serde_json::to_vec(claims).unwrap())
    );
    let signature = hmac::sign(key, input.as_bytes());
    format!("{input}.{}", B64.encode(signature))
}

/// Offline HS256 issuer. Both timestamps are in Unix seconds.
pub fn issue_token(
    secret: &str,
    sub: &str,
    th: &str,
    iat: u64,
    exp: u64,
) -> Result<String, &'static str> {
    if secret.trim().is_empty() || sub.trim().is_empty() || !valid_token_hash(th) || exp <= iat {
        return Err("invalid relay signing parameters");
    }
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
    Ok(sign(
        &key,
        HEADER,
        &Claims {
            aud: AUDIENCE.into(),
            sub: sub.into(),
            th: th.into(),
            exp,
            nbf: Some(iat),
            iat: Some(iat),
        },
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_signature_still_requires_algorithm_audience_subject_and_time() {
        let key = hmac::Key::new(hmac::HMAC_SHA256, b"test");
        let mut c = Claims {
            aud: "wrong".into(),
            sub: "agent".into(),
            th: "th".into(),
            exp: 200,
            nbf: None,
            iat: None,
        };
        let accepts =
            |header: &str, c: &Claims| verify(&key, &sign(&key, header, c), "th", 100).is_some();
        assert!(!accepts(HEADER, &c));
        c.aud = AUDIENCE.into();
        assert!(accepts(HEADER, &c));
        assert!(!accepts(r#"{"alg":"none"}"#, &c));
        c.nbf = Some(131);
        assert!(!accepts(HEADER, &c));
        c.nbf = Some(130);
        assert!(accepts(HEADER, &c));
        c.sub.clear();
        assert!(!accepts(HEADER, &c));
    }
}

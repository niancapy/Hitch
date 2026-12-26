use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;

pub const RELAY_SUBPROTOCOL: &str = "hitch-relay.v1";
pub const RELAY_PROTOCOL_VERSION: u8 = 1;
pub const MAX_CONTROL: usize = 64 * 1024;
pub const MAX_RECORD: usize = 65535;
const HEADER: usize = 42;
pub const MAX_FRAME: usize = HEADER + MAX_RECORD;

pub fn new_routing_token() -> String {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

pub fn valid_routing_token(token: &str) -> bool {
    token.len() == 43
        && token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

pub fn token_hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

fn lower_hex(value: &str, len: usize) -> bool {
    value.len() == len && value.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
}

pub fn valid_stream_id(id: &str) -> bool {
    lower_hex(id, 32)
}
pub fn valid_token_hash(th: &str) -> bool {
    lower_hex(th, 64)
}

mod decimal {
    use serde::{Deserialize, Deserializer, Serializer, de::Error};

    pub fn serialize<S: Serializer>(value: &u64, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(value)
    }
    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        let value = String::deserialize(d)?;
        if !value.bytes().all(|b| b.is_ascii_digit()) {
            return Err(D::Error::custom("invalid offset"));
        }
        value.parse().map_err(D::Error::custom)
    }
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Resume {
    pub ticket: String,
    pub streams: Vec<ResumeStream>,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ResumeStream {
    pub id: String,
    #[serde(with = "decimal")]
    pub recv_through: u64,
    #[serde(with = "decimal")]
    pub send_through: u64,
}

#[derive(Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Control {
    Register {
        v: u8,
        th: String,
        credential: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        resume: Option<Resume>,
    },
    Registered {
        v: u8,
        epoch: u64,
        window: usize,
        resume_ticket: String,
        resumed: bool,
    },
    Error {
        code: u16,
        message: String,
    },
    Open {
        id: String,
        kid: String,
    },
    Opened {
        id: String,
    },
    Ack {
        id: String,
        epoch: u64,
        #[serde(with = "decimal")]
        through: u64,
    },
    Close {
        id: String,
        code: u16,
        reason: String,
    },
    Ping,
    Pong,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum ProtocolError {
    #[error("invalid control frame")]
    Control,
    #[error("invalid data frame")]
    Data,
    #[error("invalid credit or record boundary")]
    Credit,
}

impl Control {
    fn validate(&self) -> Result<(), ProtocolError> {
        let valid = match self {
            Self::Register { v, th, resume, .. } => {
                *v == RELAY_PROTOCOL_VERSION
                    && valid_token_hash(th)
                    && resume
                        .as_ref()
                        .is_none_or(|r| r.streams.iter().all(|s| valid_stream_id(&s.id)))
            }
            Self::Registered { v, .. } => *v == RELAY_PROTOCOL_VERSION,
            Self::Open { id, .. }
            | Self::Opened { id }
            | Self::Ack { id, .. }
            | Self::Close { id, .. } => valid_stream_id(id),
            _ => true,
        };
        valid.then_some(()).ok_or(ProtocolError::Control)
    }
}

pub fn encode_control(frame: &Control) -> Result<String, ProtocolError> {
    frame.validate()?;
    let text = serde_json::to_string(frame).map_err(|_| ProtocolError::Control)?;
    if text.len() > MAX_CONTROL {
        return Err(ProtocolError::Control);
    }
    Ok(text)
}

pub fn decode_control(text: &str) -> Result<Control, ProtocolError> {
    if text.len() > MAX_CONTROL {
        return Err(ProtocolError::Control);
    }
    let frame: Control = serde_json::from_str(text).map_err(|_| ProtocolError::Control)?;
    frame.validate()?;
    Ok(frame)
}

pub struct DataFrame<'a> {
    pub id: &'a str,
    pub offset: u64,
    pub record: &'a [u8],
}

fn record_end(offset: u64, len: usize) -> Result<u64, ProtocolError> {
    if !(1..=MAX_RECORD).contains(&len) {
        return Err(ProtocolError::Data);
    }
    offset.checked_add(len as u64).ok_or(ProtocolError::Data)
}

pub fn encode_data(id: &str, offset: u64, record: &[u8]) -> Result<Vec<u8>, ProtocolError> {
    if !valid_stream_id(id) {
        return Err(ProtocolError::Data);
    }
    record_end(offset, record.len())?;
    let mut frame = Vec::with_capacity(HEADER + record.len());
    frame.extend_from_slice(&[3, 32]);
    frame.extend_from_slice(id.as_bytes());
    frame.extend_from_slice(&offset.to_be_bytes());
    frame.extend_from_slice(record);
    Ok(frame)
}

pub fn decode_data(bytes: &[u8]) -> Result<DataFrame<'_>, ProtocolError> {
    if !(HEADER + 1..=MAX_FRAME).contains(&bytes.len()) || bytes[..2] != [3, 32] {
        return Err(ProtocolError::Data);
    }
    let id = std::str::from_utf8(&bytes[2..34]).map_err(|_| ProtocolError::Data)?;
    if !valid_stream_id(id) {
        return Err(ProtocolError::Data);
    }
    let offset = u64::from_be_bytes(bytes[34..HEADER].try_into().unwrap());
    let record = &bytes[HEADER..];
    record_end(offset, record.len())?;
    Ok(DataFrame { id, offset, record })
}

/// Byte offsets are exclusive. Only complete records consume or return credit.
pub struct FlowWindow {
    capacity: usize,
    through: u64,
    ends: VecDeque<u64>,
}

impl FlowWindow {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity,
            through: 0,
            ends: VecDeque::new(),
        }
    }
    pub fn through(&self) -> u64 {
        self.through
    }
    pub fn next_offset(&self) -> u64 {
        self.ends.back().copied().unwrap_or(self.through)
    }
    pub fn available(&self) -> usize {
        self.capacity - (self.next_offset() - self.through) as usize
    }

    pub fn push(&mut self, offset: u64, len: usize) -> Result<(), ProtocolError> {
        if offset != self.next_offset() || len > self.available() {
            return Err(ProtocolError::Credit);
        }
        self.ends.push_back(record_end(offset, len)?);
        Ok(())
    }

    /// Returns the number of retained records the caller can discard.
    pub fn ack(&mut self, through: u64) -> Result<usize, ProtocolError> {
        if through == self.through {
            return Ok(0);
        }
        let count = self
            .ends
            .binary_search(&through)
            .map_err(|_| ProtocolError::Credit)?
            + 1;
        self.ends.drain(..count);
        self.through = through;
        Ok(count)
    }
}

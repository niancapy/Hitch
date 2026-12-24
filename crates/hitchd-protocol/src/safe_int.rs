//! JSON numbers shared with JavaScript must survive a round trip through Number.
use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const RANGE_ERROR: &str =
    "integer outside JavaScript safe integer range (-9007199254740991..=9007199254740991)";

pub(super) trait SafeInteger {
    fn is_safe(&self) -> bool;
}

impl SafeInteger for u64 {
    fn is_safe(&self) -> bool {
        *self <= MAX_SAFE_INTEGER
    }
}

impl SafeInteger for i64 {
    fn is_safe(&self) -> bool {
        self.unsigned_abs() <= MAX_SAFE_INTEGER
    }
}

impl<T: SafeInteger> SafeInteger for Option<T> {
    fn is_safe(&self) -> bool {
        self.as_ref().is_none_or(SafeInteger::is_safe)
    }
}

pub(super) fn serialize<T: SafeInteger + Serialize, S: Serializer>(
    value: &T,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    if !value.is_safe() {
        return Err(serde::ser::Error::custom(RANGE_ERROR));
    }
    value.serialize(serializer)
}

pub(super) fn deserialize<'de, T: SafeInteger + Deserialize<'de>, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<T, D::Error> {
    let value = T::deserialize(deserializer)?;
    if !value.is_safe() {
        return Err(serde::de::Error::custom(RANGE_ERROR));
    }
    Ok(value)
}

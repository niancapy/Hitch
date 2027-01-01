use super::*;
use std::time::{Duration, UNIX_EPOCH};

const MINUTE: i64 = 60_000;

fn offset(zone: &str) -> Option<i64> {
    if matches!(zone, "UTC" | "Z") {
        return Some(0);
    }
    let [sign, a, b, b':', c, d] = *zone.as_bytes() else {
        return None;
    };
    if ![a, b, c, d].iter().all(u8::is_ascii_digit) {
        return None;
    }
    let hour = (a - b'0') * 10 + b - b'0';
    let minute = (c - b'0') * 10 + d - b'0';
    if hour > 14 || minute >= 60 || (hour == 14 && minute != 0) {
        return None;
    }
    let n = i64::from(hour) * 60 + i64::from(minute);
    match sign {
        b'+' => Some(n),
        b'-' => Some(-n),
        _ => None,
    }
}

fn field(expr: &str, min: u32, max: u32, names: &[&str]) -> Option<u64> {
    let number = |s: &str| {
        names
            .iter()
            .position(|n| n.eq_ignore_ascii_case(s))
            .map(|i| min + i as u32)
            .or_else(|| s.parse::<u32>().ok())
    };
    let mut mask = 0;
    for part in expr.split(',') {
        let (range, step) = match part.split_once('/') {
            Some((range, step)) => (range, step.parse::<u32>().ok()?),
            None => (part, 1),
        };
        let (lo, hi) = if range == "*" {
            (min, max)
        } else if let Some((lo, hi)) = range.split_once('-') {
            (number(lo)?, number(hi)?)
        } else {
            let n = number(range)?;
            (n, if part.contains('/') { max } else { n })
        };
        if lo < min || hi > max || lo > hi || step == 0 {
            return None;
        }
        for n in (lo..=hi).step_by(step as usize) {
            mask |= 1 << n;
        }
    }
    Some(mask)
}

pub(super) struct Cron {
    minutes: u64,
    hours: u64,
    days: u64,
    months: u64,
    weekdays: u64,
    either: bool,
    zone: i64,
}

impl Cron {
    fn parse(s: &str, zone: i64) -> Option<Self> {
        let fields = s.split_whitespace().collect::<Vec<_>>();
        let [minute, hour, day, month, weekday] = fields.as_slice() else {
            return None;
        };
        let weekdays = field(
            weekday,
            0,
            7,
            &["sun", "mon", "tue", "wed", "thu", "fri", "sat"],
        )?;
        Some(Self {
            minutes: field(minute, 0, 59, &[])?,
            hours: field(hour, 0, 23, &[])?,
            days: field(day, 1, 31, &[])?,
            months: field(
                month,
                1,
                12,
                &[
                    "jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov",
                    "dec",
                ],
            )?,
            weekdays: weekdays | (weekdays >> 7),
            either: !day.starts_with('*') && !weekday.starts_with('*'),
            zone,
        })
    }

    // Search by calendar day, bounded by the longest gap between leap days.
    fn slot(&self, now: i64, forward: bool) -> Option<i64> {
        let base = now / MINUTE + self.zone + i64::from(forward);
        for index in 0..=8 * 366 {
            let day = base.div_euclid(1440) + if forward { index } else { -index };
            let seconds = u64::try_from(day * 86400).ok()?;
            let date = humantime::format_rfc3339_seconds(UNIX_EPOCH + Duration::from_secs(seconds))
                .to_string();
            let month = date[5..7].parse::<u32>().ok()?;
            let dom = date[8..10].parse::<u32>().ok()?;
            let d = self.days & (1 << dom) != 0;
            let w = self.weekdays & (1 << ((day + 4) % 7)) != 0;
            let matches = if self.either { d || w } else { d && w };
            if !matches || self.months & (1 << month) == 0 {
                continue;
            }
            for i in 0..1440 {
                let m = if forward { i } else { 1439 - i };
                let t = day * 1440 + m;
                if (if forward { t >= base } else { t <= base })
                    && self.hours & (1 << (m / 60)) != 0
                    && self.minutes & (1 << (m % 60)) != 0
                {
                    return Some((t - self.zone) * MINUTE);
                }
            }
        }
        None
    }
}

pub(super) enum Schedule {
    At(i64),
    Every(i64),
    Cron(Cron),
}

impl Schedule {
    pub fn parse(kind: ScheduleKind, expr: &str, tz: &str) -> DbResult<Self> {
        let zone = offset(tz).ok_or(DbError::InvalidPlan)?;
        text(expr, 256)?;
        let number = || {
            expr.parse::<i64>()
                .ok()
                .filter(|n| *n > 0 && *n <= MAX_SAFE_INTEGER as i64)
                .ok_or(DbError::InvalidPlan)
        };
        Ok(match kind {
            ScheduleKind::At => Self::At(number()?),
            ScheduleKind::Every => {
                Self::Every(number()?.checked_mul(1000).ok_or(DbError::InvalidPlan)?)
            }
            ScheduleKind::Cron => Self::Cron(Cron::parse(expr, zone).ok_or(DbError::InvalidPlan)?),
        })
    }

    pub fn first(&self, now: i64) -> DbResult<i64> {
        let t = match self {
            Self::At(t) => Some(*t),
            Self::Every(ms) => now.checked_add(*ms),
            Self::Cron(c) => c.slot(now, true),
        };
        t.filter(|t| *t > now && *t <= MAX_SAFE_INTEGER as i64)
            .ok_or(DbError::InvalidPlan)
    }

    pub fn advance(
        &self,
        due: i64,
        now: i64,
        missed: MissedPolicy,
        restart: bool,
    ) -> (Option<i64>, Option<i64>) {
        let (latest, next) = match self {
            Self::At(_) => (due, None),
            Self::Every(ms) => {
                let t = due + (now - due) / ms * ms;
                (
                    t,
                    t.checked_add(*ms).filter(|n| *n <= MAX_SAFE_INTEGER as i64),
                )
            }
            Self::Cron(c) => (c.slot(now, false).unwrap_or(due), c.slot(now, true)),
        };
        let grace = match self {
            Self::Every(interval) => (*interval).min(MINUTE),
            Self::At(_) | Self::Cron(_) => MINUTE,
        };
        let on_time = !restart && latest == due && now - due < grace;
        (
            (on_time || missed == MissedPolicy::CoalesceLatest).then_some(latest),
            next,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn late_poll_keeps_one_slot_but_never_catches_up_after_restart() {
        let due = 1_704_067_200_000;
        for schedule in [
            Schedule::At(due),
            Schedule::Every(30_000),
            Schedule::parse(ScheduleKind::Cron, "* * * * *", "UTC").unwrap(),
        ] {
            let slot = |late, restart| {
                schedule
                    .advance(due, due + late, MissedPolicy::Skip, restart)
                    .0
            };
            assert_eq!(slot(1250, false), Some(due));
            assert_eq!(slot(1250, true), None);
            assert_eq!(slot(60_000, false), None);
        }
        for interval in [1000, 25000] {
            let schedule = Schedule::Every(interval);
            let slot = |late| {
                schedule
                    .advance(due, due + late, MissedPolicy::Skip, false)
                    .0
            };
            assert_eq!(slot(interval - 1), Some(due));
            assert_eq!(slot(interval), None);
        }
    }

    #[test]
    fn fixed_offset_cron_and_missed_slots() {
        let cron =
            Schedule::parse(ScheduleKind::Cron, "*/15 8-10 * JAN,MAR MON-FRI", "+08:00").unwrap();
        assert_eq!(cron.first(1704067200000).unwrap(), 1704068100000);
        assert_eq!(
            cron.advance(
                1704068100000,
                1704070900000,
                MissedPolicy::CoalesceLatest,
                true
            ),
            (Some(1704070800000), Some(1704071700000))
        );
        for bad in [
            "*/0 * * * *",
            "* 24 * * *",
            "1 2 3",
            "* * * 13 7",
            "1 2 3 4 8",
        ] {
            assert!(Schedule::parse(ScheduleKind::Cron, bad, "UTC").is_err());
        }
        for bad in ["+15:00", "xx", "-08:60"] {
            assert!(Schedule::parse(ScheduleKind::Every, "1", bad).is_err());
        }
        let every = Schedule::Every(1000);
        for restart in [true, false] {
            assert_eq!(
                every.advance(10, 1000000020, MissedPolicy::Skip, restart),
                (None, Some(1000001010))
            );
            assert_eq!(
                every.advance(10, 1000000020, MissedPolicy::CoalesceLatest, restart),
                (Some(1000000010), Some(1000001010))
            );
        }
    }
}

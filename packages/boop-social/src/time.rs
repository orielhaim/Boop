use std::time::{SystemTime, UNIX_EPOCH};

use jiff::{SignedDuration, Timestamp};
use nostr::prelude::Timestamp as NostrTimestamp;

pub(crate) const SECOND: SignedDuration = SignedDuration::from_secs(1);

pub(crate) fn now() -> Timestamp {
    // Nostr and the durable ledger both use whole, nonnegative Unix seconds.
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    from_seconds(seconds).unwrap_or_else(|| {
        Timestamp::from_second(Timestamp::MAX.as_second()).expect("maximum whole UTC second")
    })
}

pub(crate) fn from_seconds(seconds: u64) -> Option<Timestamp> {
    Timestamp::from_second(i64::try_from(seconds).ok()?).ok()
}

pub(crate) fn to_nostr(time: Timestamp) -> NostrTimestamp {
    NostrTimestamp::from_secs(time.as_second().max(0) as u64)
}

pub(crate) fn shift(time: Timestamp, duration: SignedDuration) -> Timestamp {
    time.saturating_add(duration)
        .expect("fixed durations have no calendar units")
        .max(Timestamp::UNIX_EPOCH)
}

pub(crate) fn expiration_cutoff(
    expiration: Option<NostrTimestamp>,
    now: NostrTimestamp,
) -> Option<Timestamp> {
    event_expiration(expiration.filter(|expiration| *expiration >= now))
}

pub(crate) fn event_expiration(expiration: Option<NostrTimestamp>) -> Option<Timestamp> {
    // rust-nostr expires an event once the current protocol second is greater.
    from_seconds(expiration?.as_secs())?
        .checked_add(SECOND)
        .ok()
}

#[cfg(test)]
mod tests {
    use rstest::rstest;

    use super::*;

    #[rstest]
    #[case::before_expiration(99, Some(101))]
    #[case::at_expiration(100, Some(101))]
    #[case::after_expiration(101, None)]
    fn expiration_crosses_the_protocol_second(#[case] now: u64, #[case] cutoff: Option<u64>) {
        assert_eq!(
            expiration_cutoff(
                Some(NostrTimestamp::from_secs(100)),
                NostrTimestamp::from_secs(now)
            ),
            cutoff.and_then(from_seconds)
        );
    }
}

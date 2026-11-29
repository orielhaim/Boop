use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use tokio::runtime::{Builder, Handle, Runtime};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::SocialError;

#[derive(Default, uniffi::Object)]
pub struct SocialCancellation(CancellationToken);

#[uniffi::export]
impl SocialCancellation {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn cancel(&self) {
        self.0.cancel();
    }
}

impl SocialCancellation {
    pub(crate) fn is_cancelled(&self) -> bool {
        self.0.is_cancelled()
    }

    pub(crate) async fn cancelled(&self) {
        self.0.cancelled().await;
    }
}

pub(crate) fn runtime() -> Result<Runtime, SocialError> {
    Builder::new_multi_thread()
        .thread_name("boop-social")
        .worker_threads(2)
        .max_blocking_threads(2)
        .enable_all()
        .build()
        .map_err(|_| SocialError::Runtime)
}

pub(crate) async fn spawn<T: Send + 'static>(
    runtime: &Handle,
    future: impl Future<Output = Result<T, SocialError>> + Send + 'static,
) -> Result<T, SocialError> {
    runtime
        .spawn(future)
        .await
        .map_err(|_| SocialError::Runtime)?
}

#[derive(Clone, Debug)]
pub(crate) struct Operation {
    policy: CancellationToken,
    caller: CancellationToken,
    dropped: CancellationToken,
    deadline: Option<Instant>,
    pub(crate) historical_page: bool,
}

impl Operation {
    pub(crate) fn background(policy: &CancellationToken, duration: Option<Duration>) -> Self {
        Self::new(
            policy.clone(),
            SocialCancellation::new(),
            CancellationToken::new(),
            duration,
        )
    }

    pub(crate) fn policy_token(&self) -> &CancellationToken {
        &self.policy
    }

    pub(crate) fn child(&self) -> Self {
        Self {
            policy: self.policy.child_token(),
            ..self.clone()
        }
    }

    pub(crate) fn with_cancellation(&self, caller: &SocialCancellation) -> Self {
        Self {
            caller: caller.0.clone(),
            ..self.clone()
        }
    }

    pub(crate) fn new(
        policy: CancellationToken,
        caller: Arc<SocialCancellation>,
        dropped: CancellationToken,
        duration: Option<Duration>,
    ) -> Self {
        Self {
            policy,
            caller: caller.0.clone(),
            dropped,
            deadline: duration.map(|duration| Instant::now() + duration),
            historical_page: false,
        }
    }

    pub(crate) fn history_page(&self) -> Self {
        Self {
            historical_page: true,
            ..self.clone()
        }
    }

    pub(crate) fn check_cancelled(&self) -> Result<(), SocialError> {
        if self.policy.is_cancelled() || self.caller.is_cancelled() || self.dropped.is_cancelled() {
            return Err(SocialError::Cancelled);
        }
        Ok(())
    }

    pub(crate) fn check(&self) -> Result<(), SocialError> {
        self.check_cancelled()?;
        if self
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            return Err(SocialError::Deadline);
        }
        Ok(())
    }

    pub(crate) fn limited_to(&self, duration: Duration) -> Self {
        let limit = Instant::now() + duration;
        Self {
            deadline: Some(self.deadline.map_or(limit, |deadline| deadline.min(limit))),
            ..self.clone()
        }
    }

    pub(crate) fn reserve(&self, duration: Duration) -> Self {
        Self {
            deadline: self
                .deadline
                .map(|deadline| deadline.checked_sub(duration).unwrap_or_else(Instant::now)),
            ..self.clone()
        }
    }

    pub(crate) async fn wait<T>(
        &self,
        future: impl Future<Output = Result<T, SocialError>>,
    ) -> Result<T, SocialError> {
        tokio::select! {
            biased;
            () = self.policy.cancelled() => Err(SocialError::Cancelled),
            () = self.caller.cancelled() => Err(SocialError::Cancelled),
            () = self.dropped.cancelled() => Err(SocialError::Cancelled),
            () = async {
                if let Some(deadline) = self.deadline {
                    tokio::time::sleep_until(deadline).await;
                } else {
                    std::future::pending().await
                }
            } => Err(SocialError::Deadline),
            result = future => {
                self.check()?;
                result
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::future::pending;

    use rstest::rstest;

    use super::*;

    #[test]
    fn background_operations_inherit_their_policy_cancellation() {
        let policy = CancellationToken::new();
        let operation = Operation::background(&policy, None);
        assert!(operation.check().is_ok());

        policy.cancel();

        assert!(matches!(operation.check(), Err(SocialError::Cancelled)));
    }

    #[rstest]
    #[case::original_deadline(15, 0, 10)]
    #[case::shorter_limit(4, 0, 4)]
    #[case::reserved_budget(15, 3, 7)]
    #[tokio::test(start_paused = true)]
    async fn operation_uses_the_earliest_monotonic_deadline(
        #[case] limit: u64,
        #[case] reserve: u64,
        #[case] expected: u64,
    ) {
        let start = Instant::now();
        let operation = Operation::new(
            CancellationToken::new(),
            SocialCancellation::new(),
            CancellationToken::new(),
            Some(Duration::from_secs(10)),
        )
        .limited_to(Duration::from_secs(limit))
        .reserve(Duration::from_secs(reserve));
        let result: Result<(), _> = operation.wait(pending()).await;
        assert!(matches!(result, Err(SocialError::Deadline)));
        assert_eq!(Instant::now() - start, Duration::from_secs(expected));
    }
}

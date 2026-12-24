use super::{Queues, State, Status};
use crate::{
    async_delivery::outbox::{Attention, Delivery, Feedback, FeedbackSink, RecoveryQueue},
    bucket::{StoreError, change},
    delivery::key,
    mock::FileBucket,
};
use std::time::{Duration, SystemTime};

impl RecoveryQueue for Queues {
    async fn claim_due_held(
        &self,
        agent: &str,
        interval: Duration,
    ) -> Result<Option<Delivery>, StoreError> {
        if self.agent_id() != agent {
            return Err(StoreError);
        }
        let due = |s: &State| {
            let now = SystemTime::now();
            s.rows
                .iter()
                .enumerate()
                .filter(|(_, r)| {
                    matches!(r.status, Status::Held(_))
                        && now
                            .duration_since(r.changed_at)
                            .is_ok_and(|age| age >= interval)
                })
                .min_by_key(|(_, r)| (r.changed_at, r.seq))
                .map(|(i, _)| i)
        };
        if due(&self.state().await?).is_none() {
            return Ok(None);
        }
        change(&self.bucket, &self.id, |old: Option<State>| {
            let mut s = old.ok_or(StoreError)?;
            let item = due(&s).map(|i| s.lease_row(i, SystemTime::now(), self.lease));
            Ok((s, item))
        })
        .await
    }

    async fn attention(
        &self,
        agent: &str,
        after: u64,
        limit: usize,
    ) -> Result<Vec<Attention>, StoreError> {
        if self.agent_id() != agent {
            return Err(StoreError);
        }
        Ok(self
            .state()
            .await?
            .rows
            .into_iter()
            .filter(|r| r.seq > after)
            .filter_map(|r| {
                let (state, reason) = match r.status {
                    Status::Held(reason) => ("held", reason),
                    Status::Dead(reason) => ("dead", reason),
                    _ => return None,
                };
                Some(Attention {
                    cursor: r.seq,
                    seq: r.seq,
                    message_id: r.message.message_id,
                    attempts: r.attempts,
                    since: r.changed_at,
                    state,
                    reason,
                })
            })
            .take(limit.min(100))
            .collect())
    }

    async fn claim_feedback(
        &self,
        agent: &str,
        limit: usize,
        interval: Duration,
    ) -> Result<Vec<Feedback>, StoreError> {
        if self.agent_id() != agent || interval.is_zero() {
            return Err(StoreError);
        }
        let due = |r: &super::Row| {
            r.feedback.is_some() && r.feedback_due.is_none_or(|t| t <= SystemTime::now())
        };
        if !self.state().await?.rows.iter().any(due) {
            return Ok(Vec::new());
        }
        change(&self.bucket, &self.id, |old: Option<State>| {
            let mut s = old.ok_or(StoreError)?;
            let mut rows: Vec<_> = s.rows.iter_mut().filter(|r| due(r)).collect();
            rows.sort_by_key(|r| (r.feedback_due, r.seq));
            let mut batch = Vec::new();
            for r in rows.into_iter().take(limit.min(100)) {
                let delay = interval.saturating_mul(1 << r.feedback_attempts.min(5));
                r.feedback_due = Some(SystemTime::now().checked_add(delay).ok_or(StoreError)?);
                r.feedback_attempts = r.feedback_attempts.saturating_add(1);
                batch.push(r.feedback.clone().ok_or(StoreError)?);
            }
            Ok((s, batch))
        })
        .await
    }

    async fn pending_feedback(
        &self,
        agent: &str,
        limit: usize,
    ) -> Result<Vec<Feedback>, StoreError> {
        if self.agent_id() != agent {
            return Err(StoreError);
        }
        Ok(self
            .state()
            .await?
            .rows
            .into_iter()
            .filter_map(|r| r.feedback)
            .take(limit.min(100))
            .collect())
    }
    async fn confirm_feedback(&self, record: &Feedback) -> Result<(), StoreError> {
        if self.agent_id() != record.agent_id || self.instance.tenant_id != record.tenant_id {
            return Err(StoreError);
        }
        change(&self.bucket, &self.id, |old: Option<State>| {
            let mut s = old.ok_or(StoreError)?;
            let r = s
                .rows
                .iter_mut()
                .find(|r| r.message.message_id == record.message_id)
                .ok_or(StoreError)?;
            if r.feedback.as_ref().is_some_and(|f| f != record) {
                return Err(StoreError);
            }
            r.feedback = None;
            Ok((s, ()))
        })
        .await
    }
}

/// 模拟平台幂等受理。与出站队列分开提交，便于验证确认丢失后的补报。
pub struct MockFeedback(pub FileBucket);
impl FeedbackSink for MockFeedback {
    type Error = StoreError;
    async fn report(&self, record: &Feedback) -> Result<(), StoreError> {
        let slot = key((
            "mock-feedback",
            &record.tenant_id,
            &record.agent_id,
            &record.message_id,
        ));
        change(&self.0, &slot, |prev: Option<Feedback>| {
            if prev.as_ref().is_some_and(|v| v != record) {
                return Err(StoreError);
            }
            Ok((record.clone(), ()))
        })
        .await
    }
}

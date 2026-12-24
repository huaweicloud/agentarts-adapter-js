//! 每条逻辑消息的持久化进度。持有者版本由 Outbox 分配，存储版本由 Ledger 管理。
use super::Receipt;
use crate::{
    async_delivery::outbox::Delivery,
    bucket::{Bucket, StoreError, change, load},
    delivery::{Instance, key, valid_id},
};
use serde::{Deserialize, Serialize};
use std::time::SystemTime;

#[derive(Debug, thiserror::Error)]
pub enum LedgerError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error("message_id_conflict")]
    Conflict,
    #[error("stale_attempt")]
    Stale,
    #[error("missing_evidence")]
    Missing,
    #[error("invalid_ledger_transition")]
    Invalid,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum Evidence {
    Prepared,
    Deferred { at: SystemTime, reason: String },
    Sending,
    Unknown,
    Sent(Receipt),
    Retry { at: SystemTime, reason: String },
    Dead(crate::async_delivery::outbox::StopReason),
}

/// 对账、预检和发送分别计量。Sent 一旦落盘不可再转回可发送状态。
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Progress {
    pub sends: u32,
    pub deferrals: u32,
    pub evidence: Evidence,
    pub linked: bool,
    pub reviews: Vec<super::Audit>,
}

pub struct Attempt<T> {
    pub token: T,
    pub progress: Progress,
}

pub enum Transition {
    Reviewed(super::Audit),
    Defer { at: SystemTime, reason: String },
    StartSending,
    Unknown,
    Receipt(Receipt),
    Linked,
    Retry { at: SystemTime, reason: String },
    Dead(crate::async_delivery::outbox::StopReason),
}

pub trait Ledger: crate::delivery::InstanceBound + Send + Sync {
    type Token: Send + Sync;
    /// 取得更高代次的处理权。读取历史不会增加发送次数。
    fn begin(
        &self,
        delivery: &Delivery,
    ) -> impl Future<Output = Result<Attempt<Self::Token>, LedgerError>> + Send;
    /// 条件写成功后同步刷新凭据及进度。实现必须以持久化状态为准校验转换。
    fn advance(
        &self,
        attempt: &mut Attempt<Self::Token>,
        transition: Transition,
    ) -> impl Future<Output = Result<(), LedgerError>> + Send;
    fn inspect(
        &self,
        id: &str,
    ) -> impl Future<Output = Result<Option<Progress>, LedgerError>> + Send;
}

#[derive(Serialize, Deserialize)]
struct Entry {
    fingerprint: String,
    lease_id: String,
    generation: u64,
    revision: u64,
    updated_at: SystemTime,
    progress: Progress,
}

pub struct StoreToken {
    instance: Instance,
    slot: String,
    lease_id: String,
    generation: u64,
    revision: u64,
}

impl Progress {
    fn apply(&mut self, change: &Transition) -> Result<(), LedgerError> {
        use Evidence as E;
        use Transition as T;
        let next = match (&self.evidence, change) {
            (e, T::Reviewed(audit))
                if audit.attempt == self.sends
                    && self.sends > 0
                    && !self
                        .reviews
                        .iter()
                        .any(|r| r.evidence_ref == audit.evidence_ref) =>
            {
                let next = audit.outcome(e)?;
                self.reviews.push(audit.clone());
                next
            }
            (E::Prepared, T::Defer { at, reason }) => {
                self.deferrals = self.deferrals.saturating_add(1);
                E::Deferred {
                    at: *at,
                    reason: reason.clone(),
                }
            }
            (E::Prepared, T::StartSending) if self.sends < 4 => {
                self.sends += 1;
                E::Sending
            }
            (E::Sending | E::Unknown, T::Unknown) => E::Unknown,
            (E::Sending | E::Unknown, T::Receipt(r)) if valid_id(&r.remote_id) => {
                E::Sent(r.clone())
            }
            (E::Sent(old), T::Receipt(new))
                if old.remote_id == new.remote_id
                    && new.anchor.is_some()
                    && (old.anchor.is_none() || old == new) =>
            {
                E::Sent(new.clone())
            }
            (E::Sent(r), T::Linked) if r.anchor.is_some() => {
                self.linked = true;
                return Ok(());
            }
            (E::Sending | E::Unknown, T::Retry { at, reason }) if self.sends < 4 => E::Retry {
                at: *at,
                reason: reason.clone(),
            },
            (E::Prepared | E::Sending | E::Unknown, T::Dead(reason)) => E::Dead(reason.clone()),
            _ => return Err(LedgerError::Invalid),
        };
        self.evidence = next;
        Ok(())
    }
}

#[derive(Clone)]
pub struct LedgerStore<B> {
    pub bucket: B,
    pub instance: Instance,
}
impl<B: Bucket> LedgerStore<B> {
    fn slot(&self, id: &str) -> String {
        key(("ledger", &self.instance, id))
    }
}
impl<B: Bucket> Ledger for LedgerStore<B> {
    type Token = StoreToken;
    async fn inspect(&self, id: &str) -> Result<Option<Progress>, LedgerError> {
        Ok(load::<Entry>(&self.bucket, &self.slot(id))
            .await?
            .1
            .map(|e| e.progress))
    }

    async fn begin(&self, d: &Delivery) -> Result<Attempt<Self::Token>, LedgerError> {
        let m = &d.message;
        if m.agent_id != self.instance.agent_id
            || m.delivery_metadata.tenant_id != self.instance.tenant_id
        {
            return Err(LedgerError::Conflict);
        }
        let lease = &d.lease;
        let slot = self.slot(&m.message_id);
        let fingerprint = m.fingerprint();
        change(&self.bucket, &slot, |before: Option<Entry>| {
            let now = SystemTime::now();
            if lease.expires_at <= now || !valid_id(&lease.id) || lease.generation == 0 {
                return Err(LedgerError::Stale);
            }
            if before.is_none()
                && (d.attempt_count > 0 || d.reconcile_only || d.receipt_backup.is_some())
            {
                return Err(LedgerError::Missing);
            }
            let mut e = before.unwrap_or_else(|| Entry {
                fingerprint: fingerprint.clone(),
                lease_id: String::new(),
                generation: 0,
                revision: 0,
                updated_at: now,
                progress: Progress {
                    sends: 0,
                    deferrals: 0,
                    evidence: Evidence::Prepared,
                    linked: false,
                    reviews: Vec::new(),
                },
            });
            if lease.generation <= e.generation {
                return Err(LedgerError::Stale);
            }
            if e.fingerprint != fingerprint {
                return Err(LedgerError::Conflict);
            }
            if d.attempt_count > e.progress.sends {
                return Err(LedgerError::Missing);
            }
            let due = matches!(e.progress.evidence,
                Evidence::Retry { at, .. } | Evidence::Deferred { at, .. } if at <= now);
            if due && !d.reconcile_only {
                e.progress.evidence = Evidence::Prepared;
            }
            e.updated_at = now;
            e.lease_id = lease.id.clone();
            e.generation = lease.generation;
            e.revision += 1;
            let token = StoreToken {
                instance: self.instance.clone(),
                slot: slot.clone(),
                lease_id: e.lease_id.clone(),
                generation: e.generation,
                revision: e.revision,
            };
            let attempt = Attempt {
                token,
                progress: e.progress.clone(),
            };
            Ok((e, attempt))
        })
        .await
    }
    async fn advance(
        &self,
        a: &mut Attempt<Self::Token>,
        transition: Transition,
    ) -> Result<(), LedgerError> {
        let token = &a.token;
        if token.instance != self.instance {
            return Err(LedgerError::Stale);
        }
        let (revision, progress) = change(&self.bucket, &token.slot, |before: Option<Entry>| {
            let mut e = before.ok_or(LedgerError::Stale)?;
            if e.generation != token.generation
                || e.lease_id != token.lease_id
                || e.revision != token.revision
            {
                return Err(LedgerError::Stale);
            }
            e.progress.apply(&transition)?;
            e.updated_at = SystemTime::now();
            e.revision += 1;
            let result = (e.revision, e.progress.clone());
            Ok((e, result))
        })
        .await?;
        a.token.revision = revision;
        a.progress = progress;
        Ok(())
    }
}

impl<B> crate::delivery::InstanceBound for LedgerStore<B> {
    fn instance(&self) -> &crate::delivery::Instance {
        &self.instance
    }
}

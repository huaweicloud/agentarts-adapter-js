//! Mock 的收件、决定、结算和发件保存在同一版本对象中，便于复现事务与重启。
mod admission;
mod recovery;
mod transaction;
use super::FileBucket;
use crate::{
    async_delivery::inbox::{Admission, Event, SourceRecord},
    async_delivery::outbox::{
        Delivery, Dependency, Feedback, Kind, Lease, Message, Notification, NotificationWriter,
        OutboxConsumer, SendPermit, StopReason, WriteError,
    },
    bucket::{StoreError, change, load},
    delivery::{Instance, key},
    dispatcher::ordering::{Candidate, Position, eligible},
};
pub use recovery::MockFeedback;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    time::{Duration, SystemTime},
};
pub use transaction::{MockTx, SettlementError};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum Status {
    Pending,
    Sending { lease: String, until: SystemTime },
    Waiting(SystemTime),
    Held(String),
    Dead(String),
    Done,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Row {
    pub message: Message,
    pub seq: u64,
    pub attempts: u32,
    pub generation: u64,
    pub last_error: Option<String>,
    pub status: Status,
    pub enqueued_at: SystemTime,
    reconcile_only: bool,
    changed_at: SystemTime,
    #[serde(default)]
    origin: Option<String>,
    timer: Option<(String, String)>,
    #[serde(default)]
    feedback_due: Option<SystemTime>,
    #[serde(default)]
    feedback_attempts: u32,
    feedback: Option<Feedback>,
    receipt_backup: Option<crate::dispatcher::Receipt>,
}
#[derive(Default, Serialize, Deserialize)]
struct State {
    inbox: Vec<Admission>,
    completed: HashSet<String>,
    #[serde(default)]
    failures: BTreeMap<String, crate::async_delivery::inbox::ExecutionFailure>,
    sources: BTreeMap<String, SourceRecord>,
    #[serde(default)]
    timer_sessions: BTreeMap<String, String>,
    calls: BTreeMap<String, admission::PendingCall>,
    active: Option<transaction::Active>,
    claims: u64,
    rows: Vec<Row>,
    last_group: String,
}
#[derive(Clone)]
pub struct Queues {
    bucket: FileBucket,
    id: String,
    instance: Instance,
    pub lease: Duration,
}

impl From<StoreError> for WriteError {
    fn from(_: StoreError) -> Self {
        Self::Unavailable
    }
}

impl State {
    fn push(&mut self, m: &Message) -> Result<(), WriteError> {
        if let Some(prev) = self
            .rows
            .iter()
            .find(|r| r.message.message_id == m.message_id)
        {
            if prev.message.fingerprint() != m.fingerprint() {
                return Err(WriteError::Conflict);
            }
            return Ok(());
        }
        if let Dependency::After(dep) = &m.dependency
            && !self.rows.iter().any(|r| {
                r.message.message_id == *dep && r.message.ordering_key() == m.ordering_key()
            })
        {
            return Err(WriteError::Invalid);
        }
        self.register(m)?;
        self.rows.push(Row {
            message: m.clone(),
            seq: self.rows.len() as u64 + 1,
            attempts: 0,
            generation: 0,
            last_error: None,
            status: Status::Pending,
            enqueued_at: SystemTime::now(),
            reconcile_only: false,
            changed_at: SystemTime::now(),
            origin: None,
            timer: None,
            feedback_due: None,
            feedback_attempts: 0,
            feedback: None,
            receipt_backup: None,
        });
        Ok(())
    }

    fn claim(&mut self, lease: Duration) -> Option<Delivery> {
        let now = SystemTime::now();
        let mut groups: BTreeMap<String, Vec<Candidate<usize>>> = BTreeMap::new();
        let mut known = BTreeMap::new();
        for (i, r) in self.rows.iter_mut().enumerate() {
            let dep = match &r.message.dependency {
                Dependency::After(k) => known.get(k).cloned(),
                _ => None,
            };
            if matches!(dep, Some(Status::Dead(_)))
                && !matches!(r.status, Status::Done | Status::Dead(_))
            {
                r.status = Status::Dead("dependency_failed".into());
                r.changed_at = now;
                r.last_error = Some("dependency_failed".into());
                tracing::error!(message_id=%r.message.message_id,"dependency failed");
            }
            known.insert(r.message.message_id.clone(), r.status.clone());
            let pos = match r.status {
                Status::Done | Status::Dead(_) => continue,
                Status::Held(_) => Position::Blocked,
                Status::Sending { until, .. } if until > now => Position::Blocked,
                Status::Sending { .. } => Position::Recover,
                Status::Waiting(at) if at > now => Position::Backoff,
                _ if dep.is_some() && dep != Some(Status::Done) => Position::WaitingForDependency,
                _ => Position::Ready,
            };
            groups
                .entry(r.message.ordering_key())
                .or_default()
                .push(Candidate {
                    id: i,
                    position: pos,
                    urgent: r.message.urgent(),
                });
        }
        let (group, index) = groups
            .into_iter()
            .filter_map(|(k, c)| {
                let next = eligible(c);
                next.map(|i| (k, i))
            })
            .min_by_key(|(k, _)| (k <= &self.last_group, k.clone()))?;
        self.last_group = group;
        Some(self.lease_row(index, now, lease))
    }

    fn lease_row(&mut self, index: usize, now: SystemTime, lease: Duration) -> Delivery {
        let r = &mut self.rows[index];
        r.generation += 1;
        let id = key((&r.message.message_id, r.generation, now));
        let until = now + lease;
        r.status = Status::Sending {
            lease: id.clone(),
            until,
        };
        Delivery {
            message: r.message.clone(),
            seq: r.seq,
            lease: Lease {
                id,
                generation: r.generation,
                expires_at: until,
            },
            attempt_count: r.attempts,
            enqueued_at: r.enqueued_at,
            reconcile_only: r.reconcile_only,
            receipt_backup: r.receipt_backup.clone(),
        }
    }
}

impl Queues {
    pub fn new(bucket: FileBucket, instance: Instance) -> Self {
        Self {
            bucket,
            id: key(("queues", &instance)),
            instance,
            lease: Duration::from_secs(30),
        }
    }
    fn same_queue(&self, other: &Self) -> bool {
        self.id == other.id && self.bucket == other.bucket
    }
    pub fn agent_id(&self) -> &str {
        &self.instance.agent_id
    }
    async fn state(&self) -> Result<State, StoreError> {
        Ok(load::<State>(&self.bucket, &self.id)
            .await?
            .1
            .unwrap_or_default())
    }
    /// 只读检查共享目录及队列记录，不提交探测事件。
    pub async fn ready(&self) -> bool {
        self.bucket.available().await && self.state().await.is_ok()
    }
    pub async fn rows(&self) -> Result<Vec<Row>, StoreError> {
        Ok(self.state().await?.rows)
    }
    pub async fn events(&self) -> Result<Vec<Event>, StoreError> {
        Ok(self
            .state()
            .await?
            .inbox
            .into_iter()
            .map(|a| a.event)
            .collect())
    }
    /// 仅供测试导入已结算记录，不用于 Worker 和 Sender 写入。
    pub async fn seed_output(&self, m: &Message) -> Result<(), WriteError> {
        self.insert(m).await
    }

    async fn insert(&self, m: &Message) -> Result<(), WriteError> {
        if m.agent_id != self.instance.agent_id
            || m.delivery_metadata.tenant_id != self.instance.tenant_id
        {
            return Err(WriteError::Invalid);
        }
        change(&self.bucket, &self.id, |current: Option<State>| {
            let mut s = current.unwrap_or_default();
            s.push(m)?;
            Ok((s, ()))
        })
        .await
    }
    async fn update(
        &self,
        d: &Delivery,
        status: Option<Status>,
        reason: Option<&str>,
        authorize: bool,
        loss: bool,
    ) -> Result<SendPermit, StoreError> {
        if d.message.agent_id != self.instance.agent_id
            || d.message.delivery_metadata.tenant_id != self.instance.tenant_id
        {
            return Err(StoreError);
        }
        change(&self.bucket, &self.id, |current: Option<State>| {
            let mut s = current.ok_or(StoreError)?;
            let permitted =
                !authorize || d.message.kind != Kind::Approval || s.approval_active(&d.message)?;
            let r = s
                .rows
                .iter_mut()
                .find(|r| r.message.message_id == d.message.message_id)
                .ok_or(StoreError)?;
            let now = SystemTime::now();
            match &r.status {
                Status::Sending { lease, until }
                    if *lease == d.lease.id
                        && d.lease.generation == r.generation
                        && *until > now
                        && d.seq == r.seq
                        && d.message.fingerprint() == r.message.fingerprint() => {}
                _ => return Err(StoreError),
            }
            if let Some(next) = &status {
                r.changed_at = now;
                if matches!(next, Status::Held(_))
                    && let Some(proof) = &d.receipt_backup
                {
                    if r.receipt_backup.as_ref().is_some_and(|r| r != proof) {
                        return Err(StoreError);
                    }
                    r.receipt_backup = Some(proof.clone());
                }
                if matches!(next, Status::Done) {
                    r.receipt_backup = None;
                }
                if let Status::Dead(reason) = next
                    && let Some((event_id, timer_id)) = &r.timer
                    && loss
                {
                    r.feedback = Some(Feedback {
                        tenant_id: self.instance.tenant_id.clone(),
                        agent_id: self.agent_id().into(),
                        message_id: r.message.message_id.clone(),
                        event_id: event_id.clone(),
                        timer_id: timer_id.clone(),
                        reason: reason.clone(),
                    })
                }
                r.reconcile_only = matches!(next, Status::Held(_));
            }
            r.status = status.clone().unwrap_or_else(|| Status::Sending {
                lease: d.lease.id.clone(),
                until: now + self.lease,
            });
            r.attempts = r.attempts.max(d.attempt_count);
            r.last_error = reason.map(str::to_owned).or_else(|| r.last_error.clone());
            let lease = Lease {
                expires_at: now + self.lease,
                ..d.lease.clone()
            };
            Ok((
                s,
                if permitted {
                    SendPermit::Granted(lease)
                } else {
                    SendPermit::Withdrawn
                },
            ))
        })
        .await
    }
}

impl NotificationWriter for Queues {
    async fn send(&self, n: Notification) -> Result<(), WriteError> {
        let origin = n.source_key.clone();
        let lease_id = n.lease_id.clone();
        let m = Message::try_from(n)?;
        if self.instance.agent_id != m.agent_id
            || self.instance.tenant_id != m.delivery_metadata.tenant_id
        {
            return Err(WriteError::Invalid);
        }
        change(&self.bucket, &self.id, |current: Option<State>| {
            let mut s = current.ok_or(WriteError::Invalid)?;
            if !s
                .rows
                .iter()
                .any(|row| row.message.message_id == m.message_id)
                && !s.is_active(&origin, &lease_id)
            {
                return Err(WriteError::Invalid);
            }
            s.push_for(&origin, &m)?;
            Ok((s, ()))
        })
        .await
    }
}

impl OutboxConsumer for Queues {
    type Error = StoreError;
    async fn authorize_send(&self, d: &Delivery) -> Result<SendPermit, StoreError> {
        if d.reconcile_only || d.attempt_count == 0 {
            return Err(StoreError);
        }
        self.update(d, None, None, true, false).await
    }
    async fn claim_next(&self, agent: &str) -> Result<Option<Delivery>, StoreError> {
        if agent != self.instance.agent_id {
            return Err(StoreError);
        }
        let state = self.state().await?;
        if state
            .rows
            .iter()
            .all(|r| matches!(r.status, Status::Done | Status::Dead(_) | Status::Held(_)))
        {
            return Ok(None);
        }
        change(&self.bucket, &self.id, |current: Option<State>| {
            let mut s = current.ok_or(StoreError)?;
            let d = s.claim(self.lease);
            Ok((s, d))
        })
        .await
    }
    async fn mark_delivered(&self, d: &Delivery) -> Result<(), StoreError> {
        self.update(d, Some(Status::Done), None, false, false)
            .await
            .map(drop)
    }
    async fn retry(&self, d: &Delivery, at: SystemTime, reason: &str) -> Result<(), StoreError> {
        self.update(d, Some(Status::Waiting(at)), Some(reason), false, false)
            .await
            .map(drop)
    }
    async fn mark_dead(&self, d: &Delivery, reason: &StopReason) -> Result<(), StoreError> {
        self.update(
            d,
            Some(Status::Dead(reason.code().into())),
            Some(reason.code()),
            false,
            matches!(reason, StopReason::Target(_)),
        )
        .await
        .map(drop)
    }

    async fn claim_held(&self, agent: &str, id: &str) -> Result<Option<Delivery>, StoreError> {
        if agent != self.instance.agent_id {
            return Err(StoreError);
        }
        change(&self.bucket, &self.id, |current: Option<State>| {
            let mut s = current.unwrap_or_default();
            let index = s
                .rows
                .iter()
                .position(|r| r.message.message_id == id && matches!(r.status, Status::Held(_)));
            let delivery = index.map(|i| s.lease_row(i, SystemTime::now(), self.lease));
            Ok((s, delivery))
        })
        .await
    }
    async fn renew(&self, d: &Delivery) -> Result<Lease, StoreError> {
        match self.update(d, None, None, false, false).await? {
            SendPermit::Granted(lease) => Ok(lease),
            SendPermit::Withdrawn => Err(StoreError),
        }
    }
    async fn hold(&self, d: &Delivery, reason: &str) -> Result<(), StoreError> {
        self.update(
            d,
            Some(Status::Held(reason.into())),
            Some(reason),
            false,
            false,
        )
        .await
        .map(drop)
    }
}

impl crate::delivery::InstanceBound for Queues {
    fn instance(&self) -> &crate::delivery::Instance {
        &self.instance
    }
}

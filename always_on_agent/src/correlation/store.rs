use super::{Anchor, ReplyTarget};
use crate::bucket::{Bucket, StoreError, change, load};
use crate::delivery::{key, valid_id};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use std::time::SystemTime;

use crate::async_delivery::worker::invocations::ApprovalPolicy;
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Binding {
    pub target: ReplyTarget,
    pub policy: Option<ApprovalPolicy>,
}

#[derive(Debug, thiserror::Error)]
pub enum ResolveError {
    #[error("anchor_pending")]
    Pending,
    #[error("anchor_conflict")]
    Conflict,
    #[error("anchor_missing")]
    Missing,
    #[error(transparent)]
    Store(#[from] StoreError),
}

pub trait ReplyLookup: Send + Sync {
    fn resolve(
        &self,
        anchor: &Anchor,
        card: bool,
        thread_fallback: bool,
    ) -> impl Future<Output = Result<Binding, ResolveError>> + Send;
}
pub trait ReplyRegistry: Send + Sync {
    /// 普通消息在外发前预留精确锚点登记窗口，未分线程的会话也需要预留。只有同条消息的当前持有者能结束登记。
    fn track_message(
        &self,
        delivery: &crate::async_delivery::outbox::Delivery,
        pending: bool,
    ) -> impl Future<Output = Result<(), ResolveError>> + Send;

    /// 仅续期同条消息、同代次和同一会话的已有预留。返回持久化期限。
    /// None 表示没有可续期的预留。迟到心跳可忽略，普通消息的发送前检查必须拒绝。
    fn renew_message(
        &self,
        delivery: &crate::async_delivery::outbox::Delivery,
    ) -> impl Future<Output = Result<Option<SystemTime>, ResolveError>> + Send;

    /// 发送前只占用回调 ID。此时绝不允许回调恢复挂起的调用。
    fn reserve_card(
        &self,
        anchor: &Anchor,
        message_id: &str,
        binding: &Binding,
    ) -> impl Future<Output = Result<(), ResolveError>> + Send;

    fn bind(
        &self,
        anchor: Anchor,
        binding: Binding,
    ) -> impl Future<Output = Result<(), ResolveError>> + Send;
}

/// 精确映射每个锚点一个对象。线程摘要只在唯一性已确认时允许回退。
#[derive(Clone)]
pub struct Bindings<B>(pub B);

#[derive(Serialize, Deserialize)]
enum Card {
    Reserved {
        message_id: String,
        binding: Binding,
        until: DateTime<Utc>,
    },
    Confirmed(Binding),
}

#[derive(Serialize, Deserialize)]
enum Thread {
    Pending { anchor_id: String, binding: Binding },
    Unique(Binding),
    Ambiguous,
}

fn exact(a: &Anchor, card: bool) -> String {
    key(("anchor", &a.scope, &a.channel, card, &a.anchor_id))
}
fn thread(a: &Anchor) -> String {
    key(("thread", &a.scope, &a.channel))
}

impl<B: Bucket> Bindings<B> {
    async fn bind_message(&self, a: &Anchor, b: &Binding) -> Result<(), ResolveError> {
        let index = thread(a);
        let slot = exact(a, false);
        let current = load::<Binding>(&self.0, &slot).await?.1;
        if current.as_ref().is_some_and(|v| v != b) {
            return Err(ResolveError::Conflict);
        }
        // 先禁止不安全的回退，即使下一次写入中断也不会把新消息误接到旧会话。
        let needs_finish = change(
            &self.0,
            &index,
            |before: Option<Thread>| -> Result<_, ResolveError> {
                let next = match before {
                    None => Thread::Pending {
                        anchor_id: a.anchor_id.clone(),
                        binding: b.clone(),
                    },
                    Some(Thread::Unique(prev)) if prev == *b => Thread::Unique(prev),
                    Some(Thread::Pending { anchor_id, binding }) if binding == *b => {
                        Thread::Pending { anchor_id, binding }
                    }
                    _ => Thread::Ambiguous,
                };
                let finish =
                    matches!(&next,Thread::Pending{anchor_id,..} if anchor_id==&a.anchor_id);
                Ok((next, finish))
            },
        )
        .await?;
        if current.is_none() {
            change(&self.0, &slot, |old: Option<Binding>| {
                if old.as_ref().is_some_and(|v| v != b) {
                    return Err(ResolveError::Conflict);
                }
                Ok((b.clone(), ()))
            })
            .await?;
        }
        if needs_finish {
            change(
                &self.0,
                &index,
                |before: Option<Thread>| -> Result<_, ResolveError> {
                    let next = match before.ok_or(ResolveError::Missing)? {
                        Thread::Pending { anchor_id, binding }
                            if anchor_id == a.anchor_id && binding == *b =>
                        {
                            Thread::Unique(binding)
                        }
                        v => v,
                    };
                    Ok((next, ()))
                },
            )
            .await?;
        }
        Ok(())
    }
}
// 仅本次投递的心跳延长登记窗口。Held 可能持续多轮核对，核对本身不延长等待。
// 超过期限也不能把“可能已发送到另一个会话”解释成“明确未发送”。
#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Reservation {
    Timed {
        generation: u64,
        until: SystemTime,
        session_id: String,
    },
    // 旧持久化记录只有代次，不能证明回退安全。按已超时且会话未知处理。
    Unscoped(u64),
}

impl Reservation {
    fn generation(&self) -> u64 {
        match self {
            Self::Timed { generation, .. } | Self::Unscoped(generation) => *generation,
        }
    }
}

#[derive(Default, Serialize, Deserialize)]
struct PendingMessages(std::collections::BTreeMap<String, Reservation>);

fn pending_slot(scope: &str, channel: &str) -> String {
    key(("pending-messages", scope, channel))
}

impl<B: Bucket> ReplyRegistry for Bindings<B> {
    async fn track_message(
        &self,
        d: &crate::async_delivery::outbox::Delivery,
        pending: bool,
    ) -> Result<(), ResolveError> {
        let m = &d.message;
        if m.kind == crate::async_delivery::outbox::Kind::Approval {
            return Ok(());
        }
        let slot = pending_slot(&m.ordering_key(), &m.delivery_metadata.provider);
        change(&self.0, &slot, |before: Option<PendingMessages>| {
            let mut entries = before.unwrap_or_default();
            if d.lease.expires_at <= SystemTime::now()
                || entries
                    .0
                    .get(&m.message_id)
                    .is_some_and(|r| r.generation() > d.lease.generation)
            {
                return Err(ResolveError::Conflict);
            }
            if pending {
                entries.0.insert(
                    m.message_id.clone(),
                    Reservation::Timed {
                        generation: d.lease.generation,
                        until: d.lease.expires_at,
                        session_id: m.session_id.clone(),
                    },
                );
            } else {
                entries.0.remove(&m.message_id);
            }
            Ok((entries, ()))
        })
        .await
    }

    async fn renew_message(
        &self,
        d: &crate::async_delivery::outbox::Delivery,
    ) -> Result<Option<SystemTime>, ResolveError> {
        let m = &d.message;
        if d.reconcile_only || m.kind == crate::async_delivery::outbox::Kind::Approval {
            return Ok(None);
        }
        let slot = pending_slot(&m.ordering_key(), &m.delivery_metadata.provider);
        let result = change(&self.0, &slot, |before: Option<PendingMessages>| {
            // 每次版本冲突后重新检查。登记尚未开始、已释放或已交接都无需写入。
            let mut entries = before.ok_or(ResolveError::Missing)?;
            let Some(Reservation::Timed {
                generation,
                until,
                session_id,
            }) = entries.0.get_mut(&m.message_id)
            else {
                return Err(ResolveError::Missing);
            };
            if *generation != d.lease.generation || *session_id != m.session_id {
                return Err(ResolveError::Missing);
            }
            if d.lease.expires_at <= SystemTime::now() {
                return Err(ResolveError::Conflict);
            }
            *until = (*until).max(d.lease.expires_at);
            let confirmed = *until;
            Ok((entries, Some(confirmed)))
        })
        .await;
        match result {
            Err(ResolveError::Missing) => Ok(None),
            other => other,
        }
    }

    async fn reserve_card(
        &self,
        a: &Anchor,
        message_id: &str,
        binding: &Binding,
    ) -> Result<(), ResolveError> {
        let policy = binding
            .policy
            .as_ref()
            .filter(|p| p.valid())
            .ok_or(ResolveError::Conflict)?;
        if binding.target.call_id.is_none() || !valid_id(&a.anchor_id) || !valid_id(message_id) {
            return Err(ResolveError::Conflict);
        }
        change(&self.0, &exact(a, true), |prev: Option<Card>| {
            match prev {
                None => {}
                Some(Card::Reserved {
                    message_id: id,
                    binding: old,
                    ..
                }) if id == message_id && old == *binding => {}
                _ => return Err(ResolveError::Conflict),
            }
            Ok((
                Card::Reserved {
                    message_id: message_id.into(),
                    binding: binding.clone(),
                    until: policy
                        .expires_at
                        .min(Utc::now() + chrono::Duration::minutes(2)),
                },
                (),
            ))
        })
        .await
    }
    async fn bind(&self, a: Anchor, b: Binding) -> Result<(), ResolveError> {
        let card = b.policy.is_some();
        if b.target.call_id.is_some() != card
            || !valid_id(&a.anchor_id)
            || !valid_id(&b.target.session_id)
            || !valid_id(&b.target.agent_id)
            || b.policy.as_ref().is_some_and(|p| !p.valid())
        {
            return Err(ResolveError::Conflict);
        }
        if !card {
            return self.bind_message(&a, &b).await;
        }
        change(&self.0, &exact(&a, true), |prev: Option<Card>| {
            if let Some(Card::Reserved { binding: old, .. } | Card::Confirmed(old)) = prev
                && old != b
            {
                return Err(ResolveError::Conflict);
            }
            Ok((Card::Confirmed(b.clone()), ()))
        })
        .await
    }
}
impl<B: Bucket> ReplyLookup for Bindings<B> {
    async fn resolve(
        &self,
        a: &Anchor,
        card: bool,
        thread_fallback: bool,
    ) -> Result<Binding, ResolveError> {
        if card {
            return match load::<Card>(&self.0, &exact(a, true)).await?.1 {
                Some(Card::Confirmed(b)) => Ok(b),
                Some(Card::Reserved { until, .. }) if until > Utc::now() => {
                    Err(ResolveError::Pending)
                }
                _ => Err(ResolveError::Missing),
            };
        }
        let slot = exact(a, false);
        if let Some(b) = load::<Binding>(&self.0, &slot).await?.1 {
            return Ok(b);
        }
        // 预留、摘要和精确映射是独立读取。以本次读取开始时刻判断预留，
        // 避免用查询结束时的时钟误判期间已由心跳延长的旧快照。
        let pending_read_at = SystemTime::now();
        let pending = load::<PendingMessages>(&self.0, &pending_slot(&a.scope, &a.channel))
            .await?
            .1
            .unwrap_or_default();
        let summary = if thread_fallback {
            load::<Thread>(&self.0, &thread(a)).await?.1
        } else {
            None
        };
        // bind 先登记精确映射，再解除预留。跨对象读取时若登记恰好完成，精确结果优先。
        if let Some(b) = load::<Binding>(&self.0, &slot).await?.1 {
            return Ok(b);
        }
        if pending
            .0
            .values()
            .any(|r| matches!(r, Reservation::Timed { until, .. } if *until > pending_read_at))
        {
            return Err(ResolveError::Pending);
        }
        match summary {
            Some(Thread::Unique(b)) => {
                if pending.0.values().all(|r| {
                    matches!(r, Reservation::Timed { session_id, .. }
                    if *session_id == b.target.session_id)
                }) {
                    Ok(b)
                } else {
                    Err(ResolveError::Conflict)
                }
            }
            Some(Thread::Ambiguous) => Err(ResolveError::Conflict),
            Some(Thread::Pending { .. }) => Err(ResolveError::Pending),
            None => Err(ResolveError::Missing),
        }
    }
}

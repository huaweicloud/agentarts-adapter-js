use super::{Anchor, ReplyTarget};
use crate::bucket::{Bucket, StoreError, change, load};
use crate::delivery::{key, valid_id};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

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
    /// 外发前暂停缺失精确锚点的线程回退。只有同条消息的当前持有者能结束登记。
    fn track_message(
        &self,
        delivery: &crate::async_delivery::outbox::Delivery,
        pending: bool,
    ) -> impl Future<Output = Result<(), ResolveError>> + Send;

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
#[derive(Default, Serialize, Deserialize)]
struct PendingMessages(std::collections::BTreeMap<String, u64>);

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
        if m.delivery_metadata.thread_id.is_none()
            || m.kind == crate::async_delivery::outbox::Kind::Approval
        {
            return Ok(());
        }
        let slot = pending_slot(&m.ordering_key(), &m.delivery_metadata.provider);
        change(&self.0, &slot, |before: Option<PendingMessages>| {
            let mut entries = before.unwrap_or_default();
            if d.lease.expires_at <= std::time::SystemTime::now()
                || entries
                    .0
                    .get(&m.message_id)
                    .is_some_and(|g| *g > d.lease.generation)
            {
                return Err(ResolveError::Conflict);
            }
            if pending {
                entries.0.insert(m.message_id.clone(), d.lease.generation);
            } else {
                entries.0.remove(&m.message_id);
            }
            Ok((entries, ()))
        })
        .await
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
        if let Some(b) = load::<Binding>(&self.0, &exact(a, false)).await?.1 {
            return Ok(b);
        }
        if !thread_fallback {
            return Err(ResolveError::Missing);
        }
        if load::<PendingMessages>(&self.0, &pending_slot(&a.scope, &a.channel))
            .await?
            .1
            .is_some_and(|p| !p.0.is_empty())
        {
            return Err(ResolveError::Pending);
        }
        match load::<Thread>(&self.0, &thread(a)).await?.1 {
            Some(Thread::Unique(b)) => Ok(b),
            Some(Thread::Ambiguous) => Err(ResolveError::Conflict),
            Some(Thread::Pending { .. }) => Err(ResolveError::Pending),
            None => Err(ResolveError::Missing),
        }
    }
}

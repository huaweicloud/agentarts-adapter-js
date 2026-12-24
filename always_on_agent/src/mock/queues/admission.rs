//! 同一个队列版本保存来源受理记录、挂起调用、唯一决定与待消费事件。
use super::{Queues, State};
use crate::{
    async_delivery::inbox::{
        Admission, AdmissionError, Decision, EnqueueResult, EventKind, InboxWriter, SourceRecord,
    },
    async_delivery::outbox::{Kind, Message, Target, WriteError},
    async_delivery::worker::invocations::ApprovalPolicy,
    bucket::{StoreError, change},
    delivery::key,
};
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
pub(super) struct PendingCall {
    scope: String,
    anchor_id: String,
    policy: ApprovalPolicy,
    revoked: bool,
    decision: Option<RecordedDecision>,
}

/// 与回链的 scope 和 anchor_id 同行，便于核对首次消费记录。
#[derive(Serialize, Deserialize)]
struct RecordedDecision {
    outcome: Decision,
    source_key: String,
    actor_id: String,
}

impl State {
    pub(super) fn register(&mut self, m: &Message) -> Result<(), WriteError> {
        if m.kind != Kind::Approval {
            return Ok(());
        }
        let Target::ImCard { call_id, .. } = &m.target else {
            return Err(WriteError::Invalid);
        };
        let body: serde_json::Value =
            serde_json::from_slice(&m.payload).map_err(|_| WriteError::Invalid)?;
        let anchor_id = body["callback_anchor_id"]
            .as_str()
            .ok_or(WriteError::Invalid)?
            .to_owned();
        let policy: ApprovalPolicy =
            serde_json::from_value(body.clone()).map_err(|_| WriteError::Invalid)?;
        if !policy.valid() || body["call_id"] != *call_id || !crate::delivery::valid_id(&anchor_id)
        {
            return Err(WriteError::Invalid);
        }
        let id = key((&m.session_id, call_id));
        if self.calls.contains_key(&id) {
            return Err(WriteError::Conflict);
        }
        self.calls.insert(
            id,
            PendingCall {
                scope: m.ordering_key(),
                anchor_id,
                policy,
                revoked: false,
                decision: None,
            },
        );
        Ok(())
    }

    fn known(&self, source: &SourceRecord) -> Result<bool, AdmissionError> {
        if let Some(prev) = self.sources.get(&source.key) {
            prev.verify(source)?;
            return Ok(true);
        }
        Ok(false)
    }
    fn decide(&mut self, a: &Admission) -> Result<EnqueueResult, AdmissionError> {
        use AdmissionError::{DecisionConflict, Expired, Forbidden};
        let EventKind::ApprovalReply {
            session_id,
            call_id,
        } = &a.event.kind
        else {
            return if a.approval.is_none() {
                Ok(EnqueueResult::Accepted)
            } else {
                Err(Forbidden)
            };
        };
        let approval = a.approval.as_ref().ok_or(Forbidden)?;
        let call = self
            .calls
            .get_mut(&key((session_id, call_id)))
            .ok_or(Forbidden)?;
        if call.revoked
            || call.scope != approval.target_scope
            || call.anchor_id != approval.callback_anchor_id
            || call.policy.policy_version != approval.policy_version
            || !call
                .policy
                .authorized_approvers
                .contains(&approval.actor_id)
        {
            return Err(Forbidden);
        }
        match &call.decision {
            Some(d) if d.outcome == approval.decision => Ok(EnqueueResult::Duplicate),
            Some(_) => Err(DecisionConflict),
            None if call.policy.expires_at <= chrono::Utc::now() => Err(Expired),
            None => {
                call.decision = Some(RecordedDecision {
                    outcome: approval.decision,
                    source_key: a.source.key.clone(),
                    actor_id: approval.actor_id.clone(),
                });
                Ok(EnqueueResult::Accepted)
            }
        }
    }
}
impl From<StoreError> for AdmissionError {
    fn from(_: StoreError) -> Self {
        Self::Unavailable
    }
}

impl InboxWriter for Queues {
    async fn lookup(&self, source: &SourceRecord) -> Result<bool, AdmissionError> {
        if source.instance != self.instance {
            return Err(AdmissionError::Forbidden);
        }
        self.state().await?.known(source)
    }
    async fn enqueue(&self, a: Admission) -> Result<EnqueueResult, AdmissionError> {
        let route: crate::delivery::Route = serde_json::from_slice(&a.event.source_metadata)
            .map_err(|_| AdmissionError::Forbidden)?;
        if self.instance != a.source.instance
            || self.instance.tenant_id != route.tenant_id
            || self.instance.agent_id != a.event.agent_id
        {
            return Err(AdmissionError::Forbidden);
        }
        change(&self.bucket, &self.id, |current: Option<State>| {
            let mut s = current.unwrap_or_default();
            if s.known(&a.source)? {
                return Ok((s, EnqueueResult::Duplicate));
            }
            let outcome = s.decide(&a)?;
            s.sources.insert(a.source.key.clone(), a.source.clone());
            if outcome == EnqueueResult::Accepted {
                s.inbox.push(a.clone())
            }
            Ok((s, outcome))
        })
        .await
    }
}

impl State {
    pub(super) fn approval_active(&self, m: &Message) -> Result<bool, StoreError> {
        let Target::ImCard { call_id, .. } = &m.target else {
            return Ok(false);
        };
        let Some(call) = self.calls.get(&key((&m.session_id, call_id))) else {
            return Ok(false);
        };
        let body: serde_json::Value = serde_json::from_slice(&m.payload).map_err(|_| StoreError)?;
        Ok(!call.revoked
            && call.decision.is_none()
            && call.policy.expires_at > chrono::Utc::now()
            && call.scope == m.ordering_key()
            && body["callback_anchor_id"] == call.anchor_id
            && serde_json::from_value::<ApprovalPolicy>(body).is_ok_and(|p| p == call.policy))
    }
}
impl Queues {
    pub(crate) async fn approval_active(&self, m: &Message) -> Result<bool, StoreError> {
        self.state().await?.approval_active(m)
    }
    /// 模拟执行服务取消或更新授权。已决定的调用不可再次开放。
    pub async fn revise_approval(
        &self,
        session: &str,
        call_id: &str,
        policy: Option<ApprovalPolicy>,
    ) -> Result<(), StoreError> {
        change(&self.bucket, &self.id, |current: Option<State>| {
            let mut s = current.ok_or(StoreError)?;
            let call = s
                .calls
                .get_mut(&key((session, call_id)))
                .ok_or(StoreError)?;
            if call.revoked || call.decision.is_some() {
                return Err(StoreError);
            }
            if let Some(next) = &policy {
                if !next.valid() || next.policy_version <= call.policy.policy_version {
                    return Err(StoreError);
                }
                call.policy = next.clone()
            } else {
                call.revoked = true
            }
            Ok((s, ()))
        })
        .await
    }
}

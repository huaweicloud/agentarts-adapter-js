//! 入站事件、来源防重、按 Agent 领取和租约校验。

use crate::lakebase::Transaction;
use serde::{Deserialize, Serialize};
use std::time::SystemTime;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventKind {
    UserMessage { session_id: String },
    Mention { session_id: String },
    ApprovalReply { session_id: String, call_id: String },
    Trigger,
    ScheduleFire,
    FollowUpFire,
}

impl EventKind {
    pub fn session_id(&self) -> Option<&str> {
        match self {
            Self::UserMessage { session_id }
            | Self::Mention { session_id }
            | Self::ApprovalReply { session_id, .. } => Some(session_id),
            Self::Trigger | Self::ScheduleFire | Self::FollowUpFire => None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Event {
    pub agent_id: String,
    pub event_id: String,
    pub kind: EventKind,
    pub source_type: String,
    pub source_metadata: Vec<u8>,
    pub created_at: SystemTime,
    pub payload: Vec<u8>,
    pub trace_id: String,
}

/// 来源唯一域、可信操作人和业务语义在回链反查前确定。
#[derive(Clone, Serialize, Deserialize)]
pub struct SourceRecord {
    pub instance: crate::delivery::Instance,
    pub key: String,
    pub principal: String,
    pub session_id: Option<String>,
    pub fingerprint: String,
}

impl SourceRecord {
    pub fn verify(&self, request: &Self) -> Result<(), AdmissionError> {
        if self.instance != request.instance || self.principal != request.principal {
            return Err(AdmissionError::Forbidden);
        }
        if self.session_id != request.session_id {
            return Err(AdmissionError::SessionConflict);
        }
        if self.key != request.key || self.fingerprint != request.fingerprint {
            return Err(AdmissionError::Conflict);
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Admission {
    pub source: SourceRecord,
    pub event: Event,
    pub approval: Option<Approval>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Allow,
    Deny,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct Approval {
    pub actor_id: String,
    pub decision: Decision,
    pub policy_version: u64,
    pub callback_anchor_id: String,
    pub target_scope: String,
}

#[derive(Debug, thiserror::Error)]
pub enum AdmissionError {
    #[error("idempotency_conflict")]
    Conflict,
    #[error("session_conflict")]
    SessionConflict,
    #[error("forbidden")]
    Forbidden,
    #[error("decision_conflict")]
    DecisionConflict,
    #[error("approval_expired")]
    Expired,
    #[error("storage_unavailable")]
    Unavailable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnqueueResult {
    Accepted,
    Duplicate,
}

pub trait InboxWriter: crate::delivery::InstanceBound + Send + Sync {
    /// 已提交且身份、会话与业务指纹匹配才返回 true。冲突必须返回相应错误。
    fn lookup(
        &self,
        source: &SourceRecord,
    ) -> impl Future<Output = Result<bool, AdmissionError>> + Send;
    /// 原子复查来源、挂起调用和策略，提交每个受理来源及至多一次业务事件。
    fn enqueue(
        &self,
        admission: Admission,
    ) -> impl Future<Output = Result<EnqueueResult, AdmissionError>> + Send;
}

#[derive(Clone)]
pub struct Claim {
    pub agent_id: String,
    pub lease_id: String,
    /// 由可信执行侧分配。定时触发首次领取时持久化，重领复用，不回填入站报文。
    pub execution_session_id: String,
    pub events: Vec<Event>,
    /// 与 events 顺序一致的稳定来源键，跨重领保持不变。
    pub source_keys: Vec<String>,
}

/// 仅保存固定分类。重试使用绝对时间，永久失败释放执行位并保留原因。
#[derive(Debug, Clone, Copy, Serialize, Deserialize, Eq, PartialEq)]
pub enum ExecutionFailure {
    RetryAt(SystemTime),
    InvalidOutput,
    ExecutionRejected,
    Conflict,
}

pub trait InboxConsumer: crate::delivery::InstanceBound {
    type Error;
    type Tx: Transaction;

    fn claim(
        &self,
        agent_id: &str,
    ) -> impl Future<Output = Result<Option<Claim>, Self::Error>> + Send;
    fn renew(&self, claim: &Claim) -> impl Future<Output = Result<(), Self::Error>> + Send;
    /// 校验租约仍有效，并在调用者的事务中完成对应事件。
    fn complete(
        &self,
        tx: &mut Self::Tx,
        claim: &Claim,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
    /// 仅允许当前有效持有者释放执行位。RetryAt 在到期前不参与领取，其他事件可以先执行。
    fn fail(
        &self,
        claim: &Claim,
        reason: ExecutionFailure,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

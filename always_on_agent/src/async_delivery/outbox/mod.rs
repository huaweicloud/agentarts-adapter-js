//! 区分 Worker 事务入队、主动通知和出站消费三类操作。

use crate::delivery::Route;
mod recovery;
mod writers;
pub use recovery::{Attention, Feedback, FeedbackSink, RecoveryQueue};
use serde::{Deserialize, Serialize};
use std::time::SystemTime;
pub use writers::{
    Notification, NotificationWriter, OutboxWriter, OutputContext, WorkerContent, WorkerOutput,
    WriteError,
};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Target {
    ImMessage { thread_id: String },
    ImCard { recipient: String, call_id: String },
    WebInject { session_id: String },
    WebInbox { user_id: String },
    Push { recipient: String },
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Priority {
    #[default]
    Normal,
    Urgent,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Final,
    Notification,
    Reminder,
    Approval,
}

/// wire 格式中字段缺失、显式 null、指定前序 ID 是三种不同语义。
#[derive(Default, Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum Dependency {
    #[default]
    Unspecified,
    Independent,
    After(String),
}

fn dependency<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Dependency, D::Error> {
    Ok(Option::<String>::deserialize(d)?.map_or(Dependency::Independent, Dependency::After))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Message {
    pub agent_id: String,
    pub session_id: String,
    /// 同一条消息在重试时保持不变。
    pub message_id: String,
    pub target: Target,
    pub payload: Vec<u8>,
    pub delivery_metadata: Route,
    pub kind: Kind,
    pub priority: Priority,
    pub dependency: Dependency,
    pub trace_id: String,
}

impl Message {
    pub fn ordering_key(&self) -> String {
        self.delivery_metadata.ordering_key(&self.agent_id)
    }
    /// Ledger 与两种写入共用同一业务摘要。重试的 trace 和 JSON 字段排列不参与判重。
    pub fn fingerprint(&self) -> String {
        let body = serde_json::from_slice::<serde_json::Value>(&self.payload).ok();
        crate::delivery::key((
            &self.agent_id,
            &self.session_id,
            &self.target,
            &self.delivery_metadata,
            self.kind,
            self.priority,
            &self.dependency,
            &body,
            body.is_none().then_some(&self.payload),
        ))
    }
    pub fn urgent(&self) -> bool {
        self.priority == Priority::Urgent
            && self.dependency != Dependency::Unspecified
            && matches!(self.kind, Kind::Reminder | Kind::Approval)
    }
}

/// 文档中的 IM 出站记录。seq 由 Outbox 分配，写入方不得据此指定顺序。
#[derive(Deserialize)]
pub struct ImRecord {
    pub agent_id: String,
    pub session_id: String,
    pub message_id: String,
    pub target_channel: String,
    pub delivery_metadata: Route,
    pub kind: Kind,
    #[serde(default)]
    pub priority: Priority,
    #[serde(
        default,
        rename = "depends_on_message_id",
        deserialize_with = "dependency"
    )]
    pub dependency: Dependency,
    pub seq: u64,
    pub payload: serde_json::Value,
    pub trace_id: String,
}

impl TryFrom<ImRecord> for Message {
    type Error = &'static str;

    fn try_from(row: ImRecord) -> Result<Self, Self::Error> {
        let route = row.delivery_metadata;
        if !route.valid() || !row.payload.is_object() || row.seq == 0 {
            return Err("invalid_record");
        }
        let target = match row.target_channel.as_str() {
            "im_message" if row.kind != Kind::Approval => Target::ImMessage {
                thread_id: route
                    .thread_id
                    .clone()
                    .unwrap_or_else(|| route.conversation_id.clone()),
            },
            "im_card" if row.kind == Kind::Approval => Target::ImCard {
                recipient: route.conversation_id.clone(),
                call_id: row.payload["call_id"]
                    .as_str()
                    .ok_or("missing_call_id")?
                    .to_owned(),
            },
            _ => return Err("invalid_target"),
        };
        Ok(Self {
            agent_id: row.agent_id,
            session_id: row.session_id,
            message_id: row.message_id,
            target,
            delivery_metadata: route,
            kind: row.kind,
            priority: row.priority,
            dependency: row.dependency,
            trace_id: row.trace_id,
            payload: serde_json::to_vec(&row.payload).map_err(|_| "invalid_payload")?,
        })
    }
}

/// generation 由存储原子分配，同一消息每次重领严格递增；续租只更新期限。
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct Lease {
    pub id: String,
    pub generation: u64,
    pub expires_at: SystemTime,
}

#[derive(Clone, Debug)]
pub struct Delivery {
    pub message: Message,
    pub seq: u64,
    pub lease: Lease,
    pub attempt_count: u32,
    pub enqueued_at: SystemTime,
    /// 待核对领取即使中途崩溃，也不能作为首次发送处理。
    pub reconcile_only: bool,
    /// 渠道已确认但 Ledger 写失败时，hold 必须在同一租约下保存这份回执。
    pub receipt_backup: Option<crate::dispatcher::Receipt>,
}

/// 只有经确认的目标失效才能触发定时反馈，普通渠道拒绝不推断原因。
#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum TargetLoss {
    BindingDisabled,
    BotRemoved,
    PermissionRevoked,
    TargetGone,
}
impl TargetLoss {
    pub fn code(self) -> &'static str {
        match self {
            Self::BindingDisabled => "binding_disabled",
            Self::BotRemoved => "bot_removed",
            Self::PermissionRevoked => "route_revoked",
            Self::TargetGone => "target_gone",
        }
    }
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub enum StopReason {
    Target(TargetLoss),
    Other(String),
}
impl StopReason {
    pub fn code(&self) -> &str {
        match self {
            Self::Target(t) => t.code(),
            Self::Other(s) => s,
        }
    }
}
impl From<&str> for StopReason {
    fn from(v: &str) -> Self {
        Self::Other(v.to_owned())
    }
}
impl From<String> for StopReason {
    fn from(v: String) -> Self {
        Self::Other(v)
    }
}

#[derive(Debug)]
pub enum SendPermit {
    Granted(Lease),
    Withdrawn,
}

/// 领取必须按目标互斥。状态写入均须原子校验有效租约。
pub trait OutboxConsumer: crate::delivery::InstanceBound + Send + Sync {
    type Error;
    /// 与最终续租、尝试号保存同一次条件写核对挂起状态、目标、有效期和策略版本。
    fn authorize_send(
        &self,
        d: &Delivery,
    ) -> impl Future<Output = Result<SendPermit, Self::Error>> + Send;
    /// 定向领取待核对记录，只允许查证和补写，普通轮询不消费此类记录。
    fn claim_held(
        &self,
        agent_id: &str,
        message_id: &str,
    ) -> impl Future<Output = Result<Option<Delivery>, Self::Error>> + Send;
    /// 在同一次续租中保存已登记的发送尝试号，不能用心跳携带的旧值回退。
    fn renew(&self, delivery: &Delivery)
    -> impl Future<Output = Result<Lease, Self::Error>> + Send;
    /// 结果未知或需要补回执。不得由普通退避队列盲目重发。
    fn hold(
        &self,
        delivery: &Delivery,
        reason: &str,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;

    fn claim_next(
        &self,
        agent_id: &str,
    ) -> impl Future<Output = Result<Option<Delivery>, Self::Error>> + Send;
    fn mark_delivered(
        &self,
        delivery: &Delivery,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
    fn retry(
        &self,
        delivery: &Delivery,
        retry_at: SystemTime,
        reason: &str,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
    fn mark_dead(
        &self,
        delivery: &Delivery,
        reason: &StopReason,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

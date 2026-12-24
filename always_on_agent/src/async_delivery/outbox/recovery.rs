//! 供恢复任务使用的受限读写接口。待核对消息不参加普通发送。
use super::{Delivery, OutboxConsumer};
use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime};

#[derive(Debug, Serialize)]
pub struct Attention {
    /// Agent 内唯一、递增的运维游标，不依赖目标内排序号。
    pub cursor: u64,
    pub seq: u64,
    pub message_id: String,
    pub attempts: u32,
    pub since: SystemTime,
    pub state: &'static str,
    pub reason: String,
}

#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Feedback {
    pub tenant_id: String,
    pub agent_id: String,
    pub message_id: String,
    pub event_id: String,
    pub timer_id: String,
    pub reason: String,
}
pub trait FeedbackSink: Send + Sync {
    type Error;
    /// 按租户、Agent、message_id 幂等。只报告失效，不能修改定时计划。
    fn report(&self, record: &Feedback) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

pub trait RecoveryQueue: OutboxConsumer {
    /// 与 claim_held 同一租约规则，按照上次核对时间选最早到期的一条。
    fn claim_due_held(
        &self,
        agent: &str,
        interval: Duration,
    ) -> impl Future<Output = Result<Option<Delivery>, Self::Error>> + Send;
    /// 按稳定队列序号翻页，运维视图不返回正文、审批策略和凭据。
    fn attention(
        &self,
        agent: &str,
        after: u64,
        limit: usize,
    ) -> impl Future<Output = Result<Vec<Attention>, Self::Error>> + Send;
    /// 原子预占到期反馈并持久化退避截止时间。进程中断后未确认记录再次到期。
    fn claim_feedback(
        &self,
        agent: &str,
        limit: usize,
        interval: Duration,
    ) -> impl Future<Output = Result<Vec<Feedback>, Self::Error>> + Send;
    fn pending_feedback(
        &self,
        agent: &str,
        limit: usize,
    ) -> impl Future<Output = Result<Vec<Feedback>, Self::Error>> + Send;
    fn confirm_feedback(
        &self,
        record: &Feedback,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

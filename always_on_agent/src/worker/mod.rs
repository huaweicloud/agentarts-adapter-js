//! 每次领取一条 Inbox 事件，同步调用执行端并回写 Inbox 状态。
//!
//! 本版不合并、不审批、不设置领取租约、不使用事务，也不直接写 Outbox。

pub mod invocations;

use crate::inbox::Event;
use invocations::InvokeAgent;
use std::fmt::Display;

const MISSING_SESSION_ID: &str = "missing session_id";

/// Worker 对 Inbox 的最小调用需求。
///
/// TODO(inbox): `crate::inbox::InboxConsumer` 回滚后仍是多事件 `Claim`、带租约且
/// 要求事务结算的接口，不能直接满足本版“单条领取、无租约、无事务”的要求。
/// 待 inbox 接口确定后，用其适配实现替换本端口。
pub trait InboxTasks {
    type Error;

    /// 领取一条待处理事件。
    ///
    /// TODO(inbox): 最终领取应只取 `pending`、`available_at <= now()` 的一条，
    /// 按 `priority DESC, available_at ASC, event_id ASC` 排序，领取时置为
    /// `processing` 并把 `attempts` 加一；本版不设租约。
    fn claim(
        &self,
        agent_id: &str,
    ) -> impl Future<Output = Result<Option<Event>, Self::Error>> + Send;

    /// 成功结算。
    ///
    /// TODO(inbox): 最终应无事务地把事件置为 `done` 并写入 `processed_at`。
    fn complete(&self, event: &Event) -> impl Future<Output = Result<(), Self::Error>> + Send;

    /// 失败结算。
    ///
    /// TODO(inbox): 最终应无事务地把事件置为 `failed` 并写入 `processed_at`
    /// 和 `last_error`。
    fn fail(
        &self,
        event: &Event,
        reason: &str,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

/// 一次领取处理的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunResult {
    Idle,
    Done,
    Failed,
}

pub struct Worker<I, A> {
    inbox: I,
    agent: A,
}

impl<I, A> Worker<I, A> {
    pub fn new(inbox: I, agent: A) -> Self {
        Self { inbox, agent }
    }
}

impl<I, A> Worker<I, A>
where
    I: InboxTasks + Sync,
    A: InvokeAgent + Sync,
    A::Error: Display,
{
    /// 领取并处理一条事件。队列为空时不调用执行端并返回 [`RunResult::Idle`]。
    pub async fn run_once(&self, agent_id: &str) -> Result<RunResult, I::Error> {
        // TODO(inbox): 读取/领取仍待与回滚后的 inbox 接口对接，当前走本地最小端口。
        let Some(event) = self.inbox.claim(agent_id).await? else {
            return Ok(RunResult::Idle);
        };

        if !has_session_id(&event) {
            // TODO(inbox): 回滚后的接口没有无事务的失败结算，待对接后替换。
            self.inbox.fail(&event, MISSING_SESSION_ID).await?;
            return Ok(RunResult::Failed);
        }

        match self.agent.invoke(&event).await {
            Ok(()) => {
                // TODO(inbox): 回滚后的 complete 需要事务，待无事务结算接口确定。
                self.inbox.complete(&event).await?;
                Ok(RunResult::Done)
            }
            Err(error) => {
                // TODO(inbox): 回滚后的 fail 依赖旧 Claim/租约，待对接最小接口。
                self.inbox.fail(&event, &error.to_string()).await?;
                Ok(RunResult::Failed)
            }
        }
    }
}

fn has_session_id(event: &Event) -> bool {
    event
        .kind
        .session_id()
        .is_some_and(|session_id| !session_id.trim().is_empty())
}

#[cfg(test)]
mod tests;

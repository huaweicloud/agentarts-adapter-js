//! 每次领取一条 Inbox 事件，同步调用执行端并回写 Inbox 状态。
//!
//! Worker 通过 `InboxConsumer` 的领取、结算接口与 LakeBase 事务对接；不合并、不审批、
//! 不直接写 Outbox。调用执行端期间不持有数据库事务。

pub mod invocations;

use crate::inbox::json::Json;
use crate::inbox::{ClaimedEvent, InboxConsumer};
use crate::lakebase::{LakeBase, Transaction};
use invocations::{Invocation, InvokeAgent};
use std::fmt::Display;

/// 任务类事件（trigger/schedule_fire/followup_fire）没有执行会话时的占位 ID。
///
/// TODO(session): 真实新会话来源待确定，当前统一使用固定常量。
pub const TASK_SESSION_ID: &str = "session-todo";

const INVALID_CLAIM_BATCH: &str = "worker requires exactly one claimed event";
const INVALID_PAYLOAD_TEXT: &str = "payload.text must be a string";

/// 一次领取处理的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunResult {
    Idle,
    Done,
    Failed,
}

pub struct Worker<Db, I, A> {
    db: Db,
    inbox: I,
    agent: A,
}

impl<Db, I, A> Worker<Db, I, A> {
    pub fn new(db: Db, inbox: I, agent: A) -> Self {
        Self { db, inbox, agent }
    }
}

impl<Db, I, A> Worker<Db, I, A>
where
    Db: LakeBase + Sync,
    I: InboxConsumer<Tx = Db::Tx> + Sync,
    I::Error: From<Db::Error>,
    A: InvokeAgent + Sync,
    A::Error: Display,
{
    /// 领取并处理一条事件。队列为空时不调用执行端并返回 [`RunResult::Idle`]。
    pub async fn run_once(&self, agent_id: &str) -> Result<RunResult, I::Error> {
        let Some(claim) = self.inbox.claim(agent_id).await? else {
            return Ok(RunResult::Idle);
        };
        let [claimed] = claim.events.as_slice() else {
            self.inbox.fail(&claim, INVALID_CLAIM_BATCH).await?;
            return Ok(RunResult::Failed);
        };

        let Some(prompt) = prompt_text(&claimed.event.payload) else {
            self.inbox.fail(&claim, INVALID_PAYLOAD_TEXT).await?;
            return Ok(RunResult::Failed);
        };
        let invocation = Invocation {
            event_id: claimed.event_id.to_string(),
            session_id: session_id(claimed).to_owned(),
            prompt,
        };

        match self.agent.invoke(&invocation).await {
            Ok(()) => {
                let mut tx = self.db.begin().await?;
                if let Err(error) = self.inbox.complete(&mut tx, &claim).await {
                    let _ = tx.rollback().await;
                    return Err(error);
                }
                tx.commit().await?;
                Ok(RunResult::Done)
            }
            Err(error) => {
                self.inbox.fail(&claim, &error.to_string()).await?;
                Ok(RunResult::Failed)
            }
        }
    }
}

fn session_id(claimed: &ClaimedEvent) -> &str {
    claimed
        .event
        .kind
        .session_id()
        .filter(|session_id| !session_id.trim().is_empty())
        .unwrap_or(TASK_SESSION_ID)
}

fn prompt_text(payload: &[u8]) -> Option<String> {
    Json::parse(payload)
        .ok()?
        .str_field("text")
        .map(str::to_owned)
}

#[cfg(test)]
mod tests;

//! 拉取、合并、调用与结算。模型运行期间不持有数据库事务。

pub mod invocations;

use crate::async_delivery::inbox::InboxConsumer;
use crate::async_delivery::inbox::{Claim, ExecutionFailure};
use crate::async_delivery::outbox::{WorkerOutput, WriteError};
use crate::bucket::StoreError;
use crate::delivery::InstanceBound;
use crate::lakebase::{LakeBase, Transaction};

use crate::async_delivery::outbox::OutboxWriter;
use crate::session_log::SessionReader;
use invocations::InvokeAgent;
use std::time::{Duration, SystemTime};

/// 收发件接口共用同一事务类型。结算时应传入同一个事务实例。
pub struct WorkerDependencies<Db, I, O, S, A>
where
    Db: AtomicSettlement,
    I: InboxConsumer<Tx = Db::Tx>,
    O: OutboxWriter<Tx = Db::Tx>,
    S: SessionReader,
    A: InvokeAgent,
{
    pub database: Db,
    pub inbox: I,
    pub outbox: O,
    pub sessions: S,
    pub agent: A,
}

/// 事务提交也可能发现并发写冲突，调用方须区分业务冲突、失租和存储故障。
#[derive(Debug, thiserror::Error)]
pub enum SettlementError {
    #[error("incomplete_transaction")]
    Invalid,
    /// 提交可能已经生效（包括提交响应丢失），此时不得返回 Store。
    #[error("commit_unknown")]
    CommitUnknown,
    #[error("stale_claim")]
    Stale,
    #[error(transparent)]
    Output(#[from] WriteError),
    #[error(transparent)]
    Store(#[from] StoreError),
}

/// 仅有同一 Tx 类型不足以证明支持事务。实现必须能在同一提交点校验租约、发布输出并完成输入。
pub trait AtomicSettlement: LakeBase<Error = SettlementError> + InstanceBound {}

impl<Db, I, O, S, A> WorkerDependencies<Db, I, O, S, A>
where
    Db: AtomicSettlement,
    I: InboxConsumer<Tx = Db::Tx>,
    I::Error: Into<SettlementError>,
    O: OutboxWriter<Tx = Db::Tx>,
    S: SessionReader,
    A: InvokeAgent,
{
    pub async fn settle(
        &self,
        claim: &Claim,
        output: Option<WorkerOutput>,
    ) -> Result<(), SettlementError> {
        let scope = self.database.instance();
        if scope != self.inbox.instance()
            || scope != self.outbox.instance()
            || scope.agent_id != claim.agent_id
        {
            return Err(SettlementError::Invalid);
        }
        let result = self.commit_claim(claim, output).await;
        // 所有确定未提交的失败都要释放执行位，包括 begin、写入和 commit 的失败。
        // 失租后归新持有者处理。提交结果不明时先查持久化状态，禁止另写失败。
        let failure = match &result {
            Ok(()) | Err(SettlementError::Stale | SettlementError::CommitUnknown) => return result,
            Err(SettlementError::Output(WriteError::Conflict)) => ExecutionFailure::Conflict,
            Err(SettlementError::Output(WriteError::Invalid)) => ExecutionFailure::InvalidOutput,
            Err(SettlementError::Invalid) => ExecutionFailure::ExecutionRejected,
            Err(SettlementError::Output(WriteError::Unavailable) | SettlementError::Store(_)) => {
                ExecutionFailure::RetryAt(SystemTime::now() + Duration::from_secs(10))
            }
        };
        self.inbox.fail(claim, failure).await.map_err(Into::into)?;
        result
    }

    async fn commit_claim(
        &self,
        claim: &Claim,
        output: Option<WorkerOutput>,
    ) -> Result<(), SettlementError> {
        if output
            .as_ref()
            .is_some_and(|o| o.context.session_id != claim.execution_session_id)
        {
            return Err(WriteError::Invalid.into());
        }
        let mut tx = self.database.begin().await?;
        let result = async {
            if let Some(message) = output {
                self.outbox.enqueue(&mut tx, message).await?;
            }
            self.inbox
                .complete(&mut tx, claim)
                .await
                .map_err(Into::into)
        }
        .await;
        match result {
            Ok(()) => tx.commit().await,
            Err(e) => {
                // 没有请求过 commit。回滚异常单独告警，不掩盖原始错误或跳过 fail。
                if let Err(rollback) = tx.rollback().await {
                    tracing::error!(error=%rollback, cause=%e, "settlement rollback failed");
                }
                Err(e)
            }
        }
    }
}

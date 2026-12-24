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
        let result = match result {
            Ok(()) => tx.commit().await,
            Err(e) => {
                tx.rollback().await?;
                Err(e)
            }
        };
        // 提交结果未知时禁止另写失败，须按持久化完成状态恢复。业务冲突不占用执行位。
        let terminal = match &result {
            Err(SettlementError::Output(WriteError::Conflict)) => Some(ExecutionFailure::Conflict),
            Err(SettlementError::Output(WriteError::Invalid)) => {
                Some(ExecutionFailure::InvalidOutput)
            }
            _ => None,
        };
        if let Some(failure) = terminal {
            self.inbox.fail(claim, failure).await.map_err(Into::into)?;
        }
        result
    }
}

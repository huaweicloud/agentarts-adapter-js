//! 一轮执行的调用端接口，传输协议和流式帧转换由调用客户端处理。

use crate::async_delivery::inbox::Claim;
use serde::{Deserialize, Serialize};

/// 可信挂起状态的快照。由执行服务提供，禁止从模型回答推导授权。
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ApprovalPolicy {
    pub policy_version: u64,
    pub authorized_approvers: Vec<String>,
    pub expires_at: chrono::DateTime<chrono::Utc>,
}
impl ApprovalPolicy {
    pub fn valid(&self) -> bool {
        self.policy_version > 0
            && !self.authorized_approvers.is_empty()
            && self
                .authorized_approvers
                .iter()
                .all(|id| crate::delivery::valid_id(id))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum RunOutcome {
    Final {
        session_id: String,
        output: Vec<u8>,
    },
    Question {
        session_id: String,
        call_id: String,
        question: Vec<u8>,
        policy: ApprovalPolicy,
    },
    Silent {
        session_id: String,
    },
}

pub trait InvokeAgent {
    type Error;

    fn invoke(&self, claim: &Claim)
    -> impl Future<Output = Result<RunOutcome, Self::Error>> + Send;
}

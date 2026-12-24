//! HTTP 和回调入口。来源适配、验签、归一化及回复反查在本模块实现。

use crate::async_delivery::inbox::EnqueueResult;
use crate::correlation::ReplyLookup;

mod http;
mod ingest;
pub use http::{Authenticator, ServerConfig, router};
pub use ingest::{Caller, Handler, IngressError, Request, WorkerSignal};

/// 唤醒仅是提示，Worker 仍需从持久化队列补拉。
pub trait Wake {
    type Error;

    /// 提交后的进程内提示必须立即返回，禁止等待执行位、网络或队列空间。
    fn try_wake(&self, agent_id: &str) -> Result<(), Self::Error>;
}

pub struct HandlerDependencies<I, C: ReplyLookup, W: Wake> {
    pub inbox: I,
    pub correlation: C,
    pub wake: W,
}

pub trait ApiHandler {
    type Request;
    type Error;

    /// 仅在持久化成功或确认重复后返回成功结果。
    fn handle(
        &self,
        request: Self::Request,
    ) -> impl Future<Output = Result<EnqueueResult, Self::Error>> + Send;
}

#[cfg(test)]
mod tests;

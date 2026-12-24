//! 同步调用执行端 `/invocations` 的接口。
//!
//! 传输和非流式响应解析由调用客户端负责。客户端把事件转换为
//! `POST /invocations` 请求：`sessionId` 取事件的 `session_id`，
//! `eventId` 取 `event_id`，`prompt` 取 `payload` 中的 `text`。

use crate::inbox::Event;

/// 执行端接口路径。
///
/// 完整地址待联调确认后由调用客户端以常量定义。
pub const INVOCATIONS_PATH: &str = "/invocations";

pub trait InvokeAgent {
    type Error;

    /// 同步调用 `/invocations`。`Ok(())` 表示调用成功，
    /// worker 随后把对应的 Inbox 事件置为 `done`。
    fn invoke(&self, event: &Event) -> impl Future<Output = Result<(), Self::Error>> + Send;
}

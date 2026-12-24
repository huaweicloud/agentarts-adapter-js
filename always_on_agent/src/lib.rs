//! 常驻 Agent 的业务模块与服务接口。

pub mod api_handler;
pub mod async_delivery;
pub mod bucket;
pub mod correlation;
pub mod delivery;
pub mod dispatcher;
pub mod inbox;
mod json;
pub mod lakebase;
pub mod memory;
pub mod mock;
pub mod outbox;
pub mod session_log;
pub mod worker;

pub mod metrics;

/// 两个常驻进程使用相同的停止信号。
pub async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let mut terminate = signal(SignalKind::terminate()).expect("install SIGTERM handler");
        tokio::select! {
            _=terminate.recv()=>{},
            _=tokio::signal::ctrl_c()=>{},
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}

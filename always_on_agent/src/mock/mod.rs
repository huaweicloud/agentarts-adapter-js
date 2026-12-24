//! 限本地的协作模块替身。真实运行时需注入 IAM、LakeBase、Bucket 和渠道配置。
mod bucket;
mod peers;
mod worker;
pub use worker::{run_worker, run_worker_until, worker_step};
mod queues;
pub use bucket::FileBucket;
pub use peers::{MockColink, MockPlatform, settings};
pub use queues::{MockFeedback, Queues, Row, Status};
pub use queues::{MockTx, SettlementError};

pub fn number(name: &str, default: usize, max: usize) -> Result<usize, Box<dyn std::error::Error>> {
    let v = std::env::var(name).map_or(Ok(default), |s| s.parse::<usize>())?;
    if !(1..=max).contains(&v) {
        return Err(format!("invalid {name}").into());
    }
    Ok(v)
}

pub fn millis(
    name: &str,
    default: usize,
) -> Result<std::time::Duration, Box<dyn std::error::Error>> {
    Ok(std::time::Duration::from_millis(
        number(name, default, 600_000)? as u64,
    ))
}

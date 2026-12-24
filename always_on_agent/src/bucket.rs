//! 平台 Bucket 需要的最小能力。版本条件必须由存储端原子校验。
use serde::{Serialize, de::DeserializeOwned};

#[derive(Debug, thiserror::Error)]
#[error("storage unavailable or invalid record")]
pub struct StoreError;

pub struct Object {
    pub version: String,
    pub bytes: Vec<u8>,
}

pub trait Bucket: Clone + Send + Sync + 'static {
    fn read(&self, key: &str) -> impl Future<Output = Result<Option<Object>, StoreError>> + Send;
    /// expected=None 只允许首次创建。false 表示并发冲突，调用方需重读。
    fn compare_exchange(
        &self,
        key: &str,
        expected: Option<&str>,
        bytes: Vec<u8>,
    ) -> impl Future<Output = Result<bool, StoreError>> + Send;
}

pub async fn load<T: DeserializeOwned>(
    bucket: &impl Bucket,
    key: &str,
) -> Result<(Option<String>, Option<T>), StoreError> {
    match bucket.read(key).await? {
        None => Ok((None, None)),
        Some(obj) => Ok((
            Some(obj.version),
            Some(serde_json::from_slice(&obj.bytes).map_err(|_| StoreError)?),
        )),
    }
}

/// 纯状态变更，发生版本冲突时重放闭包。禁止在闭包里调用外部系统。
pub async fn change<T, R, E>(
    bucket: &impl Bucket,
    key: &str,
    mut f: impl FnMut(Option<T>) -> Result<(T, R), E>,
) -> Result<R, E>
where
    T: Serialize + DeserializeOwned,
    E: From<StoreError>,
{
    for _ in 0..32 {
        let (version, current) = load(bucket, key).await?;
        let (value, ret) = f(current)?;
        let bytes = serde_json::to_vec(&value).map_err(|_| StoreError)?;
        if bucket
            .compare_exchange(key, version.as_deref(), bytes)
            .await?
        {
            return Ok(ret);
        }
        tokio::task::yield_now().await;
    }
    Err(StoreError.into())
}

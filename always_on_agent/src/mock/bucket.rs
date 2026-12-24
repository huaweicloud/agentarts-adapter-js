//! 仅限单机模拟。两个独立进程共享目录，文件锁保护 CAS，原子替换避免读到半条记录。
use crate::bucket::{Bucket, Object, StoreError};
use crate::delivery::key;
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

#[derive(Clone, PartialEq, Eq)]
pub struct FileBucket(Arc<PathBuf>);

impl FileBucket {
    pub fn open(dir: impl AsRef<Path>) -> std::io::Result<Self> {
        std::fs::create_dir_all(&dir)?;
        Ok(Self(Arc::new(dir.as_ref().canonicalize()?)))
    }
    fn path(&self, k: &str) -> PathBuf {
        self.0.join(key(k))
    }
    pub(super) async fn available(&self) -> bool {
        let dir = self.0.clone();
        tokio::task::spawn_blocking(move || dir.is_dir())
            .await
            .unwrap_or(false)
    }
}

fn lock_file(path: &Path) -> std::io::Result<File> {
    OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_extension("lock"))
}

fn read_record(path: &Path) -> std::io::Result<Option<Object>> {
    let mut f = match File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        other => other?,
    };
    let mut version = [0; 8];
    f.read_exact(&mut version)?;
    let mut bytes = Vec::new();
    f.read_to_end(&mut bytes)?;
    Ok(Some(Object {
        version: u64::from_be_bytes(version).to_string(),
        bytes,
    }))
}

impl Bucket for FileBucket {
    async fn read(&self, k: &str) -> Result<Option<Object>, StoreError> {
        let path = self.path(k);
        tokio::task::spawn_blocking(move || {
            // 读取与原子替换共用锁文件，禁止替换仍被其他进程打开的记录。
            let lock = lock_file(&path)?;
            lock.lock_shared()?;
            read_record(&path)
        })
        .await
        .map_err(|_| StoreError)?
        .map_err(|err| {
            tracing::error!(kind=?err.kind(), "mock object read failed");
            StoreError
        })
    }
    async fn compare_exchange(
        &self,
        k: &str,
        expected: Option<&str>,
        bytes: Vec<u8>,
    ) -> Result<bool, StoreError> {
        let path = self.path(k);
        let dir = self.0.clone();
        let expected = expected.map(str::to_owned);
        tokio::task::spawn_blocking(move || -> std::io::Result<bool> {
            let lock = lock_file(&path)?;
            lock.lock()?;
            let current = read_record(&path)?;
            if current.as_ref().map(|r| &r.version) != expected.as_ref() {
                return Ok(false);
            }
            // 重复受理和空轮询无需替换同一份文件或让其他持有者重试。
            if current.is_some_and(|r| r.bytes == bytes) {
                return Ok(true);
            }
            let version = expected
                .as_deref()
                .unwrap_or("0")
                .parse::<u64>()
                .map_err(std::io::Error::other)?
                + 1;
            let mut tmp = tempfile::NamedTempFile::new_in(&*dir)?;
            tmp.write_all(&version.to_be_bytes())?;
            tmp.write_all(&bytes)?;
            tmp.as_file().sync_all()?;
            tmp.persist(path).map_err(|e| e.error)?;
            Ok(true)
        })
        .await
        .map_err(|_| StoreError)?
        .map_err(|err| {
            tracing::error!(kind=?err.kind(), "mock conditional write failed");
            StoreError
        })
    }
}

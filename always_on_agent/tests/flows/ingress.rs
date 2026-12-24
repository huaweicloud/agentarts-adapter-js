use super::*;
use always_on_agent::{
    async_delivery::inbox::{Admission, AdmissionError, EnqueueResult, SourceRecord},
    mock::{run_worker_until, worker_step},
};

#[tokio::test]
async fn ingress_checks_sizes_duplicate_keys_and_control_fields_before_persistence() {
    let f = Fixture::new();
    let v = example!("async-mention");
    let small = f
        .server(
            f.queue.clone(),
            WorkerSignal::default(),
            ServerConfig {
                max_bytes: 32,
                ..Default::default()
            },
        )
        .await;
    let err = post(&small, &v, 413).await;
    assert_eq!(err["code"], "payload_too_large");
    assert!(!err["trace_id"].as_str().unwrap().is_empty());
    let url = f.start().await;
    let body = v
        .to_string()
        .replacen("\"text\":", "\"text\":\"other\",\"text\":", 1);
    assert_eq!(
        request(&url, &v).body(body).send().await.unwrap().status(),
        400
    );
    for key in [
        "session_id",
        "delivery_metadata",
        "authorized_approvers",
        "call_id",
    ] {
        let mut t = example!("followup-fire");
        t["payload"]["callback_event"][key] = json!("other");
        post(&url, &t, 400).await;
    }
    assert!(f.queue.events().await.unwrap().is_empty());
}

#[tokio::test]
async fn slow_upload_has_a_deadline_and_consumes_a_slot_before_body_extraction() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let f = Fixture::new();
    let url = f
        .server(
            f.queue.clone(),
            WorkerSignal::default(),
            ServerConfig {
                concurrent: 1,
                upload_timeout: Duration::from_millis(750),
                ..Default::default()
            },
        )
        .await;
    let addr = url.trim_start_matches("http://").trim_end_matches('/');
    let mut socket = tokio::net::TcpStream::connect(addr).await.unwrap();
    socket.write_all(b"POST /invocations HTTP/1.1\r\nHost: localhost\r\nContent-Length: 32\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n").await.unwrap();
    let mut buf = [0; 256];
    let n = tokio::time::timeout(Duration::from_secs(3), socket.read(&mut buf))
        .await
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&buf[..n]).contains("100 Continue"));
    let v = example!("async-mention");
    assert_eq!(post(&url, &v, 429).await["retryable"], true);
    let mut rest = String::new();
    tokio::time::timeout(Duration::from_secs(5), socket.read_to_string(&mut rest))
        .await
        .unwrap()
        .unwrap();
    assert!(
        rest.contains("503") && rest.contains("upload_timeout"),
        "{rest}"
    );
    assert!(f.queue.events().await.unwrap().is_empty());
    post(&url, &v, 202).await;
    let metrics = reqwest::get(format!("{url}metrics"))
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        metrics.contains("aoa_upload_timeout_total ")
            && metrics.contains("aoa_ack_microseconds_sum ")
    );
    assert!(!metrics.contains("user-9") && !metrics.contains("im-11"));
}

struct HangAfterCommit(Queues);
impl InboxWriter for HangAfterCommit {
    async fn lookup(&self, s: &SourceRecord) -> Result<bool, AdmissionError> {
        self.0.lookup(s).await
    }
    async fn enqueue(&self, a: Admission) -> Result<EnqueueResult, AdmissionError> {
        self.0.enqueue(a).await?;
        std::future::pending().await
    }
}

#[tokio::test]
async fn timeout_after_commit_is_recoverable_with_original_id() {
    let f = Fixture::new();
    let url = f
        .server(
            HangAfterCommit(f.queue.clone()),
            WorkerSignal::default(),
            ServerConfig {
                timeout: Duration::from_millis(900),
                ..Default::default()
            },
        )
        .await;
    let v = example!("schedule-fire");
    let response = post(&url, &v, 503).await;
    assert_eq!(response["code"], "commit_unknown");
    assert_eq!(response["retryable"], true);
    assert_eq!(post(&f.start().await, &v, 202).await["duplicate"], true);
    assert_eq!(f.queue.events().await.unwrap().len(), 1);
}

#[tokio::test]
async fn ready_gate_and_worker_stop_do_not_discard_work() {
    use std::sync::atomic::Ordering;
    let f = Fixture::new();
    let cfg = ServerConfig::default();
    let ready = cfg.ready.clone();
    ready.store(false, Ordering::Release);
    let url = f
        .server(f.queue.clone(), WorkerSignal::default(), cfg)
        .await;
    let v = example!("async-mention");
    post(&url, &v, 503).await;
    assert!(f.queue.events().await.unwrap().is_empty());
    ready.store(true, Ordering::Release);
    post(&url, &v, 202).await;
    run_worker_until(f.queue.clone(), WorkerSignal::default(), async {}).await;
    assert!(f.queue.rows().await.unwrap().is_empty());
    assert!(worker_step(&f.queue).await.unwrap());
    assert!(!worker_step(&f.queue).await.unwrap());
}

impl always_on_agent::delivery::InstanceBound for HangAfterCommit {
    fn instance(&self) -> &always_on_agent::delivery::Instance {
        self.0.instance()
    }
}

//! 回环 HTTP + FileBucket，离线可重复执行。只有业务 ACK 进入 Handler 统计。
use super::*;
use always_on_agent::correlation::{Anchor, Binding, ReplyRegistry, ReplyTarget};
use std::time::Instant;
use tokio::task::JoinSet;

fn report(path: &str, boundary: &str, mut us: Vec<u128>, failed: usize) {
    us.sort_unstable();
    let p = |q: usize| us[(us.len() * q).div_ceil(100) - 1] as f64 / 1000.;
    println!(
        "{path} {boundary} n={} failed={failed} p50_ms={:.2} p95_ms={:.2} p99_ms={:.2}",
        us.len(),
        p(50),
        p(95),
        p(99)
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "local latency sample, run separately in release mode"]
async fn ack_profile() {
    let mut failures = 0;
    for path in ["first", "duplicate", "reply"] {
        let f = Fixture::new();
        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(10))
            .build()
            .unwrap();
        let m = message(example!("outbox-message"));
        Bindings(f.bucket())
            .bind(
                Anchor {
                    scope: m.ordering_key(),
                    channel: "colink".into(),
                    anchor_id: "remote-81".into(),
                },
                Binding {
                    target: ReplyTarget {
                        agent_id: m.agent_id,
                        session_id: m.session_id,
                        call_id: None,
                    },
                    policy: None,
                },
            )
            .await
            .unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::channel(256);
        let url = f
            .server(
                f.queue.clone(),
                WorkerSignal::default(),
                ServerConfig {
                    samples: Some(tx),
                    ..Default::default()
                },
            )
            .await;
        let v = if path == "reply" {
            example!("thread-reply")
        } else {
            example!("async-mention")
        };
        let url = format!("{url}invocations");
        let send = |i: usize| {
            let mut body = v.clone();
            if path != "duplicate" || i < 4 {
                body["event_id"] = json!(format!("bench-{i}"));
            }
            let req = client
                .post(&url)
                .header("x-mock-caller", "gateway")
                .header("x-mock-time", chrono::Utc::now().timestamp().to_string())
                .header("x-mock-user", "user-9")
                .header("x-mock-session", "session-chat-01")
                .json(&body);
            async move {
                let start = Instant::now();
                let response = req.send().await.unwrap();
                let status = response.status();
                let ack = response.json::<Value>().await.unwrap();
                (
                    start.elapsed().as_micros(),
                    status.as_u16() == 202 && ack["duplicate"] == (path == "duplicate" && i > 4),
                )
            }
        };
        for i in 0..5 {
            assert!(send(i).await.1);
            rx.recv().await.unwrap();
        }
        let mut wall = Vec::new();
        let mut handler = Vec::new();
        let mut failed = 0;
        for batch in 0..25 {
            let mut jobs = JoinSet::new();
            for j in 0..4 {
                jobs.spawn(send(5 + 4 * batch + j));
            }
            while let Some(r) = jobs.join_next().await {
                let (us, ok) = r.unwrap();
                if !ok {
                    failed += 1;
                }
                wall.push(us);
                handler.push(rx.try_recv().unwrap().as_micros());
            }
        }
        report(path, "handler", handler, failed);
        report(path, "loopback", wall, failed);
        failures += failed;
    }
    assert_eq!(failures, 0);
}

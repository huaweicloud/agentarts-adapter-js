use super::*;
use always_on_agent::mock::Status;
use std::process::{Child, Command, Stdio};
use tokio::time::{sleep, timeout};

struct Process(Child);
impl Drop for Process {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(binary: &str, f: &Fixture, port: u16) -> Process {
    let mut cmd = Command::new(binary);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Process(
        cmd.env("AOA_BACKEND", "mock")
            .env("AOA_MOCK_DIR", f.dir.path())
            .env("AOA_PORT", port.to_string())
            .env("AOA_POLL_MIN_MS", "20")
            .env("AOA_POLL_MAX_MS", "100")
            .env("AOA_AGENT_ID", "agent-a")
            .env("AOA_TENANT_ID", "tenant-demo")
            .env("AOA_CHANNEL_ID", "binding-2")
            .env("AOA_BOT_ID", "bot-4")
            .env("AOA_CONCURRENCY", "2")
            .stdout(Stdio::null())
            .spawn()
            .unwrap(),
    )
}

async fn boot(f: &Fixture) -> (Process, String) {
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let url = format!("http://127.0.0.1:{port}/");
    let mut runtime = start(env!("CARGO_BIN_EXE_agent-runtime"), f, port);
    let http = reqwest::Client::builder().no_proxy().build().unwrap();
    timeout(Duration::from_secs(10), async {
        loop {
            assert!(runtime.0.try_wait().unwrap().is_none());
            if http
                .get(format!("{url}ready"))
                .send()
                .await
                .is_ok_and(|r| r.status().is_success())
            {
                break;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .expect("agent-runtime readiness");
    (runtime, url)
}

async fn wait_for_rows(f: &Fixture, n: usize, state: Status) {
    let mut seen = Vec::new();
    timeout(Duration::from_secs(10), async {
        loop {
            let rows = f.queue.rows().await.unwrap();
            seen = rows
                .iter()
                .map(|r| (r.message.kind, r.status.clone(), r.attempts))
                .collect();
            if rows.len() == n && rows.iter().all(|r| r.status == state) {
                return;
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("waiting for {n} {state:?}, saw {seen:?}"));
}

#[tokio::test]
async fn independent_binaries_recover_pending_outputs_and_share_card_anchors() {
    let f = Fixture::new();
    let (runtime, url) = boot(&f).await;
    let mut ask = example!("async-mention");
    ask["payload"]["text"] = json!("/mock-approval");
    for v in [&ask, &example!("followup-fire"), &example!("schedule-fire")] {
        assert_eq!(post(&url, v, 202).await["duplicate"], false);
    }
    wait_for_rows(&f, 3, Status::Pending).await;
    drop(runtime);
    let _dispatcher = start(env!("CARGO_BIN_EXE_dispatcher"), &f, 0);
    wait_for_rows(&f, 3, Status::Done).await;
    let (_restarted, url) = boot(&f).await;
    assert_eq!(post(&url, &ask, 202).await["duplicate"], true);
    let rows = f.queue.rows().await.unwrap();
    let payload: Value = serde_json::from_slice(
        &rows
            .iter()
            .find(|r| r.message.kind == always_on_agent::async_delivery::outbox::Kind::Approval)
            .unwrap()
            .message
            .payload,
    )
    .unwrap();
    let mut reply = example!("approval-reply");
    reply["payload"]["callback_anchor_id"] = payload["callback_anchor_id"].clone();
    assert_eq!(post(&url, &reply, 202).await["duplicate"], false);
    assert_eq!(post(&url, &reply, 202).await["duplicate"], true);
    wait_for_rows(&f, 4, Status::Done).await;
    assert!(
        f.queue
            .rows()
            .await
            .unwrap()
            .iter()
            .all(|r| r.attempts == 1)
    );
}

#[test]
fn unsupported_backends_cannot_fall_back_to_mock() {
    let f = Fixture::new();
    for bin in [
        env!("CARGO_BIN_EXE_agent-runtime"),
        env!("CARGO_BIN_EXE_dispatcher"),
    ] {
        for backend in ["lakebase", "unknown"] {
            let mut cmd = Command::new(bin);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000);
            }
            let output = cmd
                .env("AOA_BACKEND", backend)
                .env("AOA_MOCK_DIR", f.dir.path())
                .output()
                .unwrap();
            assert!(!output.status.success());
            if backend == "lakebase" {
                assert!(String::from_utf8_lossy(&output.stderr).contains("atomic_settlement"))
            }
        }
    }
}

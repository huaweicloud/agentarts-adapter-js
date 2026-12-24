use always_on_agent::{
    api_handler::{Handler, HandlerDependencies, ServerConfig, Wake, WorkerSignal, router},
    async_delivery::inbox::InboxWriter,
    async_delivery::outbox::{ImRecord, Message},
    correlation::Bindings,
    delivery::Instance,
    dispatcher::{DispatchConfig, Dispatcher, LedgerStore, Step},
    mock::{FileBucket, MockColink, MockPlatform, Queues},
};
use serde_json::{Value, json};
use std::time::{Duration, SystemTime};

macro_rules! example {
    ($name:literal) => {
        serde_json::from_str::<Value>(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/docs/examples/",
            $name,
            ".json"
        )))
        .unwrap()
    };
}

fn message(v: Value) -> Message {
    Message::try_from(serde_json::from_value::<ImRecord>(v).unwrap()).unwrap()
}

fn card() -> Message {
    let mut v = example!("outbox-card");
    v["payload"]["expires_at"] = json!(chrono::Utc::now() + chrono::Duration::minutes(30));
    message(v)
}

struct Fixture {
    dir: tempfile::TempDir,
    platform: MockPlatform,
    queue: Queues,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let platform = MockPlatform {
            bucket: FileBucket::open(dir.path()).unwrap(),
            artifact_until: chrono::Utc::now() + chrono::Duration::minutes(30),
            instance: Instance {
                tenant_id: "tenant-demo".into(),
                agent_id: "agent-a".into(),
            },
            channel: "binding-2".into(),
            bot: "bot-4".into(),
        };
        let queue = Queues::new(
            FileBucket::open(dir.path()).unwrap(),
            platform.instance.clone(),
        );
        Self {
            dir,
            platform,
            queue,
        }
    }
    fn bucket(&self) -> FileBucket {
        FileBucket::open(self.dir.path()).unwrap()
    }
    fn dispatcher<C>(
        &self,
        channel: C,
    ) -> Dispatcher<Queues, Bindings<FileBucket>, LedgerStore<FileBucket>, C, MockPlatform> {
        let instance = self.platform.instance.clone();
        Dispatcher {
            config: DispatchConfig::new(instance.clone()),
            outbox: Queues::new(self.bucket(), instance.clone()),
            correlation: Bindings(self.bucket()),
            ledger: LedgerStore {
                bucket: self.bucket(),
                instance,
            },
            channel,
            routes: self.platform.clone(),
        }
    }
    async fn server<I: InboxWriter + 'static, W: Wake + Send + Sync + 'static>(
        &self,
        inbox: I,
        wake: W,
        config: ServerConfig,
    ) -> String {
        let handler = Handler {
            instance: self.platform.instance.clone(),
            deps: HandlerDependencies {
                inbox,
                correlation: Bindings(self.bucket()),
                wake,
            },
        };
        serve(router(handler, self.platform.clone(), config)).await
    }
    async fn start(&self) -> String {
        self.server(
            self.queue.clone(),
            WorkerSignal::default(),
            ServerConfig::default(),
        )
        .await
    }
}

async fn serve(app: axum::Router) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    format!("http://{addr}/")
}

fn request(base: &str, v: &Value) -> reqwest::RequestBuilder {
    let caller = if matches!(v["source_type"].as_str(), Some("timer" | "followup")) {
        "timer"
    } else {
        "gateway"
    };
    let mut r = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .post(format!("{base}invocations"))
        .header("x-mock-caller", caller)
        .header("x-mock-time", chrono::Utc::now().timestamp().to_string())
        .header(
            "x-mock-user",
            v["source_metadata"]["sender_id"].as_str().unwrap(),
        )
        .json(v);
    if let Some(session) = v["session_id"].as_str() {
        r = r.header("x-mock-session", session);
    }
    r
}
async fn post(base: &str, v: &Value, expected: u16) -> Value {
    let response = request(base, v).send().await.unwrap();
    let status = response.status();
    let body = response.json::<Value>().await.unwrap();
    assert_eq!(status, expected, "{body}");
    body
}

#[path = "flows/admission.rs"]
mod admission;
#[path = "flows/colink.rs"]
mod colink;
#[path = "flows/processes.rs"]
mod processes;
#[path = "flows/recovery.rs"]
mod recovery;

#[path = "flows/contracts.rs"]
mod contracts;

#[path = "flows/leases.rs"]
mod leases;

#[path = "flows/ingress.rs"]
mod ingress;

#[path = "flows/profile.rs"]
mod profile;

#[path = "flows/operations.rs"]
mod operations;

#[path = "flows/regressions.rs"]
mod regressions;

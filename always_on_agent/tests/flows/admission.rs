use super::*;
use always_on_agent::{
    async_delivery::inbox::{Admission, AdmissionError, EnqueueResult, EventKind, SourceRecord},
    mock::{Status, run_worker},
};
use tokio::task::JoinSet;

#[tokio::test]
async fn concurrent_replays_have_one_commit_and_conflicts_do_not_overwrite() {
    let mut f = Fixture::new();
    let base = f.start().await;
    let mut jobs = JoinSet::new();
    for i in 0..10 {
        let mut v = example!("async-mention");
        v["trace_id"] = json!(format!("trace-{i}"));
        let url = base.clone();
        jobs.spawn(async move { post(&url, &v, 202).await });
    }
    let mut first = 0;
    while let Some(job) = jobs.join_next().await {
        let ack = job.unwrap();
        if ack == example!("ack-accepted") {
            first += 1
        } else {
            assert_eq!(ack, example!("ack-duplicate"))
        }
    }
    assert_eq!(first, 1);
    for (section, field) in [("payload", "text"), ("source_metadata", "thread_id")] {
        let mut v = example!("async-mention");
        v[section][field] = json!("changed");
        assert_eq!(post(&base, &v, 409).await["code"], "idempotency_conflict");
    }
    assert_eq!(f.queue.events().await.unwrap().len(), 1);
    f.platform.bot = "another-bot".into();
    let mut v = example!("async-mention");
    v["source_metadata"]["bot_id"] = json!("another-bot");
    assert_eq!(post(&f.start().await, &v, 202).await["duplicate"], false);
    assert_eq!(f.queue.events().await.unwrap().len(), 2);
}

#[tokio::test]
async fn authentication_permissions_and_overload_fail_before_writing() {
    let f = Fixture::new();
    let url = f.start().await;
    let v = example!("async-mention");
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let endpoint = format!("{url}invocations");
    assert_eq!(
        client
            .post(&endpoint)
            .json(&v)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    assert_eq!(
        client
            .post(&endpoint)
            .header("x-mock-time", "1")
            .header("x-mock-caller", "timer")
            .json(&example!("schedule-fire"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    let mut bad = v.clone();
    bad.as_object_mut().unwrap().remove("session_id");
    post(&url, &bad, 400).await;
    bad = v.clone();
    bad["agent_id"] = json!("foreign");
    post(&url, &bad, 403).await;
    bad = v.clone();
    bad["source_metadata"]["tenant_id"] = json!("foreign");
    post(&url, &bad, 403).await;
    bad = v.clone();
    bad["event_type"] = json!("schedule_fire");
    post(&url, &bad, 403).await;
    let full = f
        .server(
            f.queue.clone(),
            WorkerSignal::default(),
            ServerConfig {
                concurrent: 0,
                ..Default::default()
            },
        )
        .await;
    assert_eq!(post(&full, &v, 429).await["retryable"], true);
    assert!(f.queue.events().await.unwrap().is_empty());
}

struct LostAck(Queues);
impl InboxWriter for LostAck {
    async fn lookup(&self, s: &SourceRecord) -> Result<bool, AdmissionError> {
        self.0.lookup(s).await
    }
    async fn enqueue(&self, a: Admission) -> Result<EnqueueResult, AdmissionError> {
        self.0.enqueue(a).await?;
        Err(AdmissionError::Unavailable)
    }
}
struct NoWake;
impl Wake for NoWake {
    type Error = ();
    fn try_wake(&self, _: &str) -> Result<(), ()> {
        Err(())
    }
}

#[tokio::test]
async fn lost_commit_response_and_lost_wake_recover_without_double_work() {
    let f = Fixture::new();
    let failed = f
        .server(LostAck(f.queue.clone()), NoWake, ServerConfig::default())
        .await;
    let url = f
        .server(f.queue.clone(), NoWake, ServerConfig::default())
        .await;
    let v = example!("async-mention");
    assert_eq!(post(&failed, &v, 503).await["retryable"], true);
    assert_eq!(post(&url, &v, 202).await, example!("ack-duplicate"));
    post(&url, &example!("followup-fire"), 202).await;
    assert!(f.queue.rows().await.unwrap().is_empty());
    let worker = tokio::spawn(run_worker(f.queue.clone(), WorkerSignal::default()));
    tokio::time::timeout(Duration::from_secs(5), async {
        while f.queue.rows().await.unwrap().len() != 2 {
            tokio::time::sleep(Duration::from_millis(10)).await
        }
    })
    .await
    .unwrap();
    worker.abort();
    let rows = f.queue.rows().await.unwrap();
    assert_ne!(rows[0].message.session_id, rows[1].message.session_id);
    assert_eq!(
        rows[0].message.ordering_key(),
        rows[1].message.ordering_key()
    );
    let d = f.dispatcher(MockColink(f.bucket()));
    for _ in 0..2 {
        assert_eq!(d.step().await.unwrap(), Step::Delivered);
    }
    assert!(
        f.queue
            .rows()
            .await
            .unwrap()
            .iter()
            .all(|r| r.status == Status::Done)
    );
    assert_eq!(post(&url, &v, 202).await, example!("ack-duplicate"));
    assert_eq!(d.step().await.unwrap(), Step::Idle);
}

#[tokio::test]
async fn timer_contract_omits_session_and_preserves_each_planned_instant() {
    let f = Fixture::new();
    let url = f.start().await;
    for mut v in [example!("followup-fire"), example!("schedule-fire")] {
        for sid in [json!("old"), json!(""), Value::Null] {
            v["session_id"] = sid;
            post(&url, &v, 400).await;
        }
        v.as_object_mut().unwrap().remove("session_id");
        for dup in [false, true] {
            assert_eq!(post(&url, &v, 202).await["duplicate"], dup);
        }
    }
    let mut v = example!("schedule-fire");
    v["payload"]["scheduled_at"] = json!("2026-12-23T01:00:00Z");
    post(&url, &v, 400).await;
    v["event_id"] = json!("schedule-15@2026-12-23T01:00:00Z");
    post(&url, &v, 202).await;
    v["payload"]["timer_id"] = json!("schedule-16");
    v["event_id"] = json!("schedule-16@2026-12-23T01:00:00Z");
    post(&url, &v, 202).await;
    let events = f.queue.events().await.unwrap();
    assert_eq!(events.len(), 4);
    assert!(events.iter().all(|e| e.kind.session_id().is_none()));
}

#[tokio::test]
async fn approval_requires_exact_anchor_and_accepts_one_authorized_decision() {
    let f = Fixture::new();
    let url = f.start().await;
    let d = f.dispatcher(MockColink(f.bucket()));
    f.queue.seed_output(&card()).await.unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Delivered);
    let reply = example!("approval-reply");
    let mut bad = reply.clone();
    bad["source_metadata"]["sender_id"] = json!("intruder");
    post(&url, &bad, 403).await;
    bad = reply.clone();
    bad["payload"]["callback_anchor_id"] = json!("not-this-card");
    post(&url, &bad, 409).await;
    let mut other = reply.clone();
    other["event_id"] = json!("callback-94");
    let (a, b) = tokio::join!(post(&url, &reply, 202), post(&url, &other, 202));
    assert_ne!(a["duplicate"], b["duplicate"]);
    other["payload"]["decision"] = json!("deny");
    post(&url, &other, 409).await;
    let events = f.queue.events().await.unwrap();
    assert_eq!(events.len(), 1);
    let expected = example!("approval-event");
    assert_eq!(
        events[0].kind,
        EventKind::ApprovalReply {
            session_id: "session-chat-01".into(),
            call_id: "call-6".into()
        }
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&events[0].payload).unwrap(),
        expected["payload"]
    );
}

#[tokio::test]
async fn pending_card_and_concurrent_opposite_decisions() {
    use always_on_agent::correlation::{Anchor, Binding, ReplyRegistry, ReplyTarget};
    let f = Fixture::new();
    let url = f.start().await;
    let registry = Bindings(f.bucket());
    let m = card();
    f.queue.seed_output(&m).await.unwrap();
    let anchor = Anchor {
        scope: m.ordering_key(),
        channel: "colink".into(),
        anchor_id: "card-72".into(),
    };
    let b = Binding {
        target: ReplyTarget {
            agent_id: m.agent_id.clone(),
            session_id: m.session_id.clone(),
            call_id: Some("call-6".into()),
        },
        policy: Some(serde_json::from_slice(&m.payload).unwrap()),
    };
    let mut allow = example!("approval-reply");
    registry
        .reserve_card(&anchor, &m.message_id, &b)
        .await
        .unwrap();
    assert_eq!(post(&url, &allow, 503).await["code"], "anchor_pending");
    assert!(f.queue.events().await.unwrap().is_empty());
    assert!(
        registry
            .reserve_card(&anchor, "another-message", &b)
            .await
            .is_err()
    );
    registry.bind(anchor.clone(), b.clone()).await.unwrap();
    let mut deny = allow.clone();
    deny["event_id"] = json!("callback-94");
    deny["payload"]["decision"] = json!("deny");
    let (left, right) = tokio::join!(request(&url, &allow).send(), request(&url, &deny).send());
    let mut codes = [
        left.unwrap().status().as_u16(),
        right.unwrap().status().as_u16(),
    ];
    codes.sort();
    assert_eq!(codes, [202, 409]);
    let mut expired = b;
    expired.policy.as_mut().unwrap().expires_at = chrono::Utc::now() - chrono::Duration::seconds(1);
    expired.target.call_id = Some("expired-call".into());
    assert!(
        registry
            .bind(anchor.clone(), expired.clone())
            .await
            .is_err()
    );
    registry
        .bind(
            Anchor {
                anchor_id: "old".into(),
                ..anchor
            },
            expired,
        )
        .await
        .unwrap();
    allow["event_id"] = json!("expired-callback");
    allow["payload"]["callback_anchor_id"] = json!("old");
    post(&url, &allow, 403).await;
    assert_eq!(f.queue.events().await.unwrap().len(), 1);
}

#[tokio::test]
async fn lost_approval_commit_response_replays_the_same_decision_only() {
    let f = Fixture::new();
    f.queue.seed_output(&card()).await.unwrap();
    assert_eq!(
        f.dispatcher(MockColink(f.bucket())).step().await.unwrap(),
        Step::Delivered
    );
    let failed = f
        .server(LostAck(f.queue.clone()), NoWake, ServerConfig::default())
        .await;
    let mut callback = example!("approval-reply");
    post(&failed, &callback, 503).await;
    let url = f.start().await;
    assert_eq!(post(&url, &callback, 202).await["duplicate"], true);
    callback["event_id"] = json!("another-id");
    callback["payload"]["decision"] = json!("deny");
    assert_eq!(
        post(&url, &callback, 409).await["code"],
        "decision_conflict"
    );
    assert_eq!(f.queue.events().await.unwrap().len(), 1);
}

impl always_on_agent::delivery::InstanceBound for LostAck {
    fn instance(&self) -> &always_on_agent::delivery::Instance {
        self.0.instance()
    }
}

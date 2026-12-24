use super::*;
use always_on_agent::{
    async_delivery::inbox::{
        Admission, AdmissionError, EnqueueResult, InboxConsumer, SourceRecord,
    },
    async_delivery::outbox::WriteError,
    async_delivery::outbox::{
        Dependency, OutboxWriter, OutputContext, Priority, WorkerContent, WorkerOutput,
    },
    async_delivery::worker::invocations::ApprovalPolicy,
    correlation::{Anchor, Binding, ReplyRegistry, ReplyTarget},
    lakebase::{LakeBase, Transaction},
    mock::SettlementError,
};

#[tokio::test]
async fn authenticated_replay_survives_thread_ambiguity_but_new_reply_requires_resolution() {
    let f = Fixture::new();
    let url = f.start().await;
    let m = message(example!("outbox-message"));
    let registry = Bindings(f.bucket());
    let mut reply = example!("thread-reply");
    for (id, session) in [("first", "session-chat-01"), ("second", "new-session")] {
        let anchor = Anchor {
            scope: m.ordering_key(),
            channel: "colink".into(),
            anchor_id: id.into(),
        };
        let target = ReplyTarget {
            agent_id: m.agent_id.clone(),
            session_id: session.into(),
            call_id: None,
        };
        registry
            .bind(
                anchor,
                Binding {
                    target,
                    policy: None,
                },
            )
            .await
            .unwrap();
        reply["trace_id"] = json!(id);
        assert_eq!(post(&url, &reply, 202).await["duplicate"], id == "second");
    }
    let mut changed = reply.clone();
    changed["source_metadata"]["sender_id"] = json!("intruder");
    post(&url, &changed, 403).await;
    reply["event_id"] = json!("new-event");
    assert_eq!(post(&url, &reply, 409).await["code"], "anchor_conflict");
    assert_eq!(f.queue.events().await.unwrap().len(), 1);
}

#[tokio::test]
async fn duplicate_decision_also_reserves_each_callback_id() {
    let f = Fixture::new();
    let url = f.start().await;
    let dispatcher = f.dispatcher(MockColink(f.bucket()));
    let mut second = example!("outbox-card");
    second["message_id"] = json!("new-card");
    second["payload"]["expires_at"] = json!(chrono::Utc::now() + chrono::Duration::minutes(30));
    second["payload"]["call_id"] = json!("call-7");
    second["payload"]["callback_anchor_id"] = json!("card-73");
    for m in [card(), message(second)] {
        f.queue.seed_output(&m).await.unwrap();
        assert_eq!(dispatcher.step().await.unwrap(), Step::Delivered);
    }
    let mut v = example!("approval-reply");
    assert_eq!(post(&url, &v, 202).await["duplicate"], false);
    v["event_id"] = json!("callback-94");
    assert_eq!(post(&url, &v, 202).await["duplicate"], true);
    v["payload"]["callback_anchor_id"] = json!("card-73");
    assert_eq!(post(&url, &v, 409).await["code"], "idempotency_conflict");
    assert_eq!(f.queue.events().await.unwrap().len(), 1);
    v["event_id"] = json!("callback-95");
    assert_eq!(post(&url, &v, 202).await["duplicate"], false);
}

// 在 Handler 验权后、原子写入前确定性模拟挂起状态变化。
struct ReviseAtCommit(Queues, Option<ApprovalPolicy>);
impl InboxWriter for ReviseAtCommit {
    async fn lookup(&self, s: &SourceRecord) -> Result<bool, AdmissionError> {
        self.0.lookup(s).await
    }
    async fn enqueue(&self, a: Admission) -> Result<EnqueueResult, AdmissionError> {
        assert_eq!(a.approval.as_ref().unwrap().policy_version, 1);
        self.0
            .revise_approval("session-chat-01", "call-6", self.1.clone())
            .await?;
        InboxWriter::enqueue(&self.0, a).await
    }
}

#[tokio::test]
async fn final_write_rejects_revocation_and_stale_policy_even_for_same_actor() {
    let mut policy: ApprovalPolicy = serde_json::from_slice(&card().payload).unwrap();
    policy.policy_version += 1;
    for update in [None, Some(policy)] {
        let f = Fixture::new();
        f.queue.seed_output(&card()).await.unwrap();
        assert_eq!(
            f.dispatcher(MockColink(f.bucket())).step().await.unwrap(),
            Step::Delivered
        );
        let url = f
            .server(
                ReviseAtCommit(f.queue.clone(), update),
                WorkerSignal::default(),
                ServerConfig::default(),
            )
            .await;
        post(&url, &example!("approval-reply"), 403).await;
        assert!(f.queue.events().await.unwrap().is_empty());
    }
}

fn approval() -> WorkerOutput {
    let m = card();
    let context = OutputContext {
        agent_id: m.agent_id,
        session_id: m.session_id,
        message_id: m.message_id,
        delivery_metadata: m.delivery_metadata,
        trace_id: m.trace_id,
    };
    let content = WorkerContent::Approval {
        text: "confirm?".into(),
        call_id: "call-6".into(),
        callback_anchor_id: "card-72".into(),
        policy: serde_json::from_slice(&m.payload).unwrap(),
    };
    WorkerOutput {
        context,
        content,
        priority: Priority::Urgent,
        dependency: Dependency::Independent,
    }
}

#[tokio::test]
async fn one_transaction_publishes_card_pending_call_and_inbox_completion_or_none() {
    let f = Fixture::new();
    let q = &f.queue;
    let url = f.start().await;
    post(&url, &example!("async-mention"), 202).await;
    let claim = q.claim("agent-a").await.unwrap().unwrap();
    let output = approval();
    let mut tx = q.begin().await.unwrap();
    OutboxWriter::enqueue(q, &mut tx, output.clone())
        .await
        .unwrap();
    q.complete(&mut tx, &claim).await.unwrap();
    tx.rollback().await.unwrap();
    assert!(q.rows().await.unwrap().is_empty());
    assert!(
        q.revise_approval("session-chat-01", "call-6", None)
            .await
            .is_err()
    );
    let mut tx = q.begin().await.unwrap();
    OutboxWriter::enqueue(q, &mut tx, output.clone())
        .await
        .unwrap();
    let mut conflict = output.clone();
    conflict.context.message_id = "other-card-same-call".into();
    OutboxWriter::enqueue(q, &mut tx, conflict).await.unwrap();
    q.complete(&mut tx, &claim).await.unwrap();
    assert!(matches!(
        tx.commit().await,
        Err(SettlementError::Output(WriteError::Conflict))
    ));
    assert!(q.rows().await.unwrap().is_empty());
    assert!(
        q.revise_approval("session-chat-01", "call-6", None)
            .await
            .is_err()
    );
    let mut tx = q.begin().await.unwrap();
    OutboxWriter::enqueue(q, &mut tx, output).await.unwrap();
    q.complete(&mut tx, &claim).await.unwrap();
    tx.commit().await.unwrap();
    assert!(q.claim("agent-a").await.unwrap().is_none());
    assert_eq!(q.rows().await.unwrap().len(), 1);
    assert_eq!(
        f.dispatcher(MockColink(f.bucket())).step().await.unwrap(),
        Step::Delivered
    );
    assert_eq!(
        post(&url, &example!("approval-reply"), 202).await["duplicate"],
        false
    );
    assert!(
        q.revise_approval("session-chat-01", "call-6", None)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn stale_worker_cannot_publish_pending_call_or_finish_another_claim() {
    let f = Fixture::new();
    let q = &f.queue;
    post(&f.start().await, &example!("async-mention"), 202).await;
    let first = q.claim("agent-a").await.unwrap().unwrap();
    let mut tx = q.begin().await.unwrap();
    OutboxWriter::enqueue(q, &mut tx, approval()).await.unwrap();
    q.complete(&mut tx, &first).await.unwrap();
    q.fail(
        &first,
        always_on_agent::async_delivery::inbox::ExecutionFailure::RetryAt(SystemTime::now()),
    )
    .await
    .unwrap();
    let second = q.claim("agent-a").await.unwrap().unwrap();
    assert_ne!(first.lease_id, second.lease_id);
    assert_eq!(first.source_keys, second.source_keys);
    assert!(matches!(tx.commit().await, Err(SettlementError::Stale)));
    assert!(q.rows().await.unwrap().is_empty());
    assert!(
        q.revise_approval("session-chat-01", "call-6", None)
            .await
            .is_err()
    );
    let mut silent = q.begin().await.unwrap();
    q.complete(&mut silent, &second).await.unwrap();
    silent.commit().await.unwrap();
    assert!(q.claim("agent-a").await.unwrap().is_none());
    assert!(q.rows().await.unwrap().is_empty());
}

#[tokio::test]
async fn timer_fingerprint_normalizes_timezone_and_excludes_transport_properties() {
    let f = Fixture::new();
    let url = f.start().await;
    let mut v = example!("schedule-fire");
    v["payload"]["access_token"] = json!("mock-secret");
    v["payload"]["callback_event"]["token"] = json!("mock-secret");
    post(&url, &v, 202).await;
    let mut replay = example!("schedule-fire");
    replay["payload"]["scheduled_at"] = json!("2026-12-22T09:00:00+08:00");
    assert_eq!(post(&url, &replay, 202).await["duplicate"], true);
    let events = f.queue.events().await.unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(
        serde_json::from_slice::<Value>(&events[0].payload).unwrap(),
        example!("schedule-fire")["payload"]
    );
    replay["payload"]["callback_event"]["text"] = json!("changed");
    post(&url, &replay, 409).await;
}

impl always_on_agent::delivery::InstanceBound for ReviseAtCommit {
    fn instance(&self) -> &always_on_agent::delivery::Instance {
        self.0.instance()
    }
}

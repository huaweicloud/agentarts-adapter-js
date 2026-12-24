use super::*;
use always_on_agent::{
    async_delivery::outbox::{Dependency, OutboxConsumer},
    dispatcher::{Channel, Connector, Evidence, Failure, Ledger, LedgerError, Receipt, Transition},
    mock::Status,
};
use std::sync::atomic::{AtomicUsize, Ordering};

#[tokio::test]
async fn only_independent_urgent_work_can_bypass_a_normal_retry() {
    let f = Fixture::new();
    let q = &f.queue;
    let first = message(example!("outbox-message"));
    let mut second = first.clone();
    second.message_id = "second".into();
    let reminder = message(example!("outbox-reminder"));
    let mut dependent = card();
    dependent.dependency = Dependency::After(first.message_id.clone());
    for m in [&first, &second, &reminder, &dependent] {
        q.seed_output(m).await.unwrap()
    }
    let (a, b) = tokio::join!(q.claim_next("agent-a"), q.claim_next("agent-a"));
    let leased: Vec<_> = [a.unwrap(), b.unwrap()].into_iter().flatten().collect();
    assert_eq!(leased.len(), 1);
    assert_eq!(leased[0].message, first);
    q.retry(
        &leased[0],
        SystemTime::now() + Duration::from_secs(120),
        "backoff",
    )
    .await
    .unwrap();
    let urgent = q.claim_next("agent-a").await.unwrap().unwrap();
    assert_eq!(urgent.message, reminder);
    assert!(q.claim_next("agent-a").await.unwrap().is_none());
    q.mark_delivered(&urgent).await.unwrap();
    assert!(q.claim_next("agent-a").await.unwrap().is_none());
    let mut elsewhere = second.clone();
    elsewhere.message_id = "third".into();
    elsewhere.delivery_metadata.conversation_id = "other".into();
    q.seed_output(&elsewhere).await.unwrap();
    assert_eq!(
        q.claim_next("agent-a").await.unwrap().unwrap().message,
        elsewhere
    );
}

#[derive(Default)]
struct Unknown(AtomicUsize);
impl Connector for Unknown {
    type Error = Failure;
    async fn deliver(&self, _: &Message) -> Result<Receipt, Failure> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Err(Failure::Unknown)
    }
}
impl Channel for Unknown {}

#[tokio::test]
async fn sender_replays_are_idempotent_without_combining_distinct_messages() {
    use always_on_agent::async_delivery::outbox::{
        Notification, NotificationWriter, OutputContext, WriteError,
    };
    let f = Fixture::new();
    let final_result = message(example!("outbox-message"));
    use always_on_agent::async_delivery::inbox::InboxConsumer;
    post(&f.start().await, &example!("async-mention"), 202).await;
    let claim = f.queue.claim("agent-a").await.unwrap().unwrap();
    let mut n = Notification {
        source_key: claim.source_keys[0].clone(),
        lease_id: claim.lease_id.clone(),
        context: OutputContext {
            agent_id: final_result.agent_id.clone(),
            session_id: final_result.session_id.clone(),
            message_id: "progress-1".into(),
            delivery_metadata: final_result.delivery_metadata.clone(),
            trace_id: "trace".into(),
        },
        text: "progress".into(),
    };
    f.queue.send(n.clone()).await.unwrap();
    n.context.trace_id = "replay".into();
    f.queue.send(n.clone()).await.unwrap();
    n.context.message_id = "progress-2".into();
    f.queue.send(n.clone()).await.unwrap();
    n.text = "changed".into();
    assert!(matches!(
        f.queue.send(n.clone()).await,
        Err(WriteError::Conflict)
    ));
    f.queue.seed_output(&final_result).await.unwrap();
    n.context.message_id = final_result.message_id.clone();
    assert!(matches!(f.queue.send(n).await, Err(WriteError::Conflict)));
    let d = f.dispatcher(MockColink(f.bucket()));
    for _ in 0..3 {
        assert_eq!(d.step().await.unwrap(), Step::Delivered);
    }
    assert_eq!(d.step().await.unwrap(), Step::Idle);
    assert_eq!(f.queue.rows().await.unwrap().len(), 3);
}

#[tokio::test]
async fn uncertain_result_survives_restart_and_blocks_only_its_target() {
    let f = Fixture::new();
    let m = message(example!("outbox-message"));
    f.queue.seed_output(&m).await.unwrap();
    f.queue
        .seed_output(&message(example!("outbox-reminder")))
        .await
        .unwrap();
    let d = f.dispatcher(Unknown::default());
    assert_eq!(d.step().await.unwrap(), Step::Held);
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 1);
    assert_eq!(
        d.ledger
            .inspect(&m.message_id)
            .await
            .unwrap()
            .map(|p| p.evidence),
        Some(Evidence::Unknown)
    );
    let restarted = f.dispatcher(MockColink(f.bucket()));
    assert_eq!(restarted.step().await.unwrap(), Step::Idle);
    let mut other = m.clone();
    other.message_id = "independent".into();
    other.delivery_metadata.conversation_id = "other".into();
    other.payload = br#"{"text":"independent"}"#.to_vec();
    f.queue.seed_output(&other).await.unwrap();
    assert_eq!(restarted.step().await.unwrap(), Step::Delivered);
    assert!(matches!(
        f.queue.rows().await.unwrap()[0].status,
        Status::Held(_)
    ));
    assert_eq!(d.reconcile_held(&m.message_id).await.unwrap(), Step::Held);
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 1);
    // 渠道此时才查到原先的受理记录。
    restarted.channel.deliver(&m).await.unwrap();
    assert_eq!(
        restarted.reconcile_held(&m.message_id).await.unwrap(),
        Step::Delivered
    );
    assert_eq!(
        restarted.reconcile_held(&m.message_id).await.unwrap(),
        Step::Idle
    );
    assert_eq!(restarted.step().await.unwrap(), Step::Delivered);
}

#[tokio::test]
async fn lost_lease_cannot_settle_and_persisted_receipt_never_resends() {
    let mut f = Fixture::new();
    let m = message(example!("outbox-message"));
    f.queue.seed_output(&m).await.unwrap();
    let first = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    let mut attempt = d.ledger.begin(&first).await.unwrap();
    d.ledger
        .advance(&mut attempt, Transition::StartSending)
        .await
        .unwrap();
    let receipt = d.channel.deliver(&m).await.unwrap();
    d.ledger
        .advance(&mut attempt, Transition::Receipt(receipt))
        .await
        .unwrap();
    // 用正常租期保存回执，再让 Mock 给最后一次续租返回短期限。
    // 按实际期限等待，避免文件 I/O 在测试前置步骤中提前耗尽租期。
    f.queue.lease = Duration::from_millis(10);
    let lease = f.queue.renew(&first).await.unwrap();
    while let Ok(remaining) = lease.expires_at.duration_since(SystemTime::now()) {
        tokio::time::sleep(remaining + Duration::from_millis(1)).await;
    }
    assert!(f.queue.renew(&first).await.is_err());
    let restarted = f.dispatcher(Unknown::default());
    assert_eq!(restarted.step().await.unwrap(), Step::Delivered);
    assert_eq!(restarted.channel.0.load(Ordering::Relaxed), 0);
    assert!(f.queue.mark_dead(&first, &"late".into()).await.is_err());
    assert!(f.queue.renew(&first).await.is_err());
    assert!(matches!(
        d.ledger.advance(&mut attempt, Transition::Unknown).await,
        Err(LedgerError::Stale)
    ));
    assert_eq!(f.queue.rows().await.unwrap()[0].status, Status::Done);
}

#[tokio::test]
async fn recovery_queries_sending_intent_and_rejects_changed_content() {
    let f = Fixture::new();
    let mut m = message(example!("outbox-message"));
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    let mut claimed = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    let mut a = d.ledger.begin(&claimed).await.unwrap();
    d.ledger
        .advance(&mut a, Transition::StartSending)
        .await
        .unwrap();
    d.channel.deliver(&m).await.unwrap();
    f.queue
        .retry(&claimed, SystemTime::now(), "simulate_recovery")
        .await
        .unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Delivered);
    assert_eq!(f.queue.rows().await.unwrap()[0].attempts, 1);
    m.payload = br#"{"text":"changed"}"#.to_vec();
    assert!(matches!(
        {
            claimed.message = m;
            claimed.lease.generation += 2;
            d.ledger.begin(&claimed).await
        },
        Err(LedgerError::Conflict)
    ));
}

#[tokio::test]
async fn expired_or_invalid_cards_and_revoked_routes_do_not_reach_channel() {
    let f = Fixture::new();
    let mut v = example!("outbox-card");
    v["payload"]["expires_at"] = json!("2001-01-01T00:00:00Z");
    f.queue.seed_output(&message(v.clone())).await.unwrap();
    v["message_id"] = json!("missing-policy");
    v["payload"]
        .as_object_mut()
        .unwrap()
        .remove("authorized_approvers");
    assert!(f.queue.seed_output(&message(v)).await.is_err());
    let mut m = message(example!("outbox-message"));
    m.delivery_metadata.bot_id = "revoked".into();
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(Unknown::default());
    for _ in 0..2 {
        assert_eq!(d.step().await.unwrap(), Step::Dead)
    }
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn queue_and_ledger_treat_reordered_json_and_new_traces_as_the_same_output() {
    let f = Fixture::new();
    let m = message(example!("outbox-message"));
    let mut replay = m.clone();
    replay.trace_id = "trace-changed".into();
    let body: Value = serde_json::from_slice(&m.payload).unwrap();
    replay.payload = format!(
        r#"{{ "text": {}, "artifact_ref": {} }}"#,
        body["text"], body["artifact_ref"]
    )
    .into_bytes();
    assert_ne!(m.payload, replay.payload);
    assert_eq!(m.fingerprint(), replay.fingerprint());
    let q = &f.queue;
    q.seed_output(&m).await.unwrap();
    q.seed_output(&replay).await.unwrap();
    assert_eq!(q.rows().await.unwrap().len(), 1);
    let d = f.dispatcher(MockColink(f.bucket()));
    let first = q.claim_next("agent-a").await.unwrap().unwrap();
    d.ledger.begin(&first).await.unwrap();
    q.retry(&first, SystemTime::now(), "test_handoff")
        .await
        .unwrap();
    let mut second = q.claim_next("agent-a").await.unwrap().unwrap();
    second.message = replay;
    d.ledger.begin(&second).await.unwrap();
}

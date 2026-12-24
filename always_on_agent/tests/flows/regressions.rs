use super::operations::fault;
use super::*;
use always_on_agent::{
    async_delivery::outbox::{Delivery, Feedback, FeedbackSink, RecoveryQueue, TargetLoss},
    bucket::{Bucket, Object, StoreError},
    correlation::{Anchor, Binding, ReplyRegistry, ResolveError},
    dispatcher::{Channel, Connector, Evidence, Failure, Ledger, Receipt},
    mock::worker_step,
};
use always_on_agent::{
    dispatcher::{ReviewSource, RouteCheck, RouteError, Verdict, VerifiedReview},
    mock::Status,
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

struct Partial;
impl Connector for Partial {
    type Error = Failure;
    async fn deliver(&self, _: &Message) -> Result<Receipt, Failure> {
        Ok(Receipt {
            remote_id: "remote-found".into(),
            anchor: None,
        })
    }
}
impl Channel for Partial {}
#[derive(Default)]
struct Proof(AtomicUsize);
impl ReviewSource for Proof {
    async fn verified(&self, m: &Message) -> Option<VerifiedReview> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Some(VerifiedReview {
            message_id: m.message_id.clone(),
            fingerprint: m.fingerprint(),
            attempt: 1,
            operator_id: "trusted-operator".into(),
            evidence_ref: "case-1".into(),
            verdict: Verdict::Delivered(Receipt {
                remote_id: "remote-found".into(),
                anchor: Some(Anchor {
                    scope: m.ordering_key(),
                    channel: "colink".into(),
                    anchor_id: "card-72".into(),
                }),
            }),
        })
    }
}
#[tokio::test]
async fn partial_backup_accepts_verified_positive_anchor_repair() {
    for fail in [usize::MAX, 2] {
        let f = Fixture::new();
        let m = card();
        let id = &m.message_id;
        f.queue.seed_output(&m).await.unwrap();
        let d = f.dispatcher(Partial);
        let d = Dispatcher {
            ledger: LedgerStore {
                instance: d.ledger.instance,
                bucket: fault(&f, fail),
            },
            config: d.config,
            channel: d.channel,
            routes: d.routes,
            correlation: d.correlation,
            outbox: d.outbox,
        };
        assert_eq!(d.step().await.unwrap(), Step::Held);
        let d = f.dispatcher(Partial);
        assert_eq!(d.reconcile_held(id).await.unwrap(), Step::Held);
        let p = d.ledger.inspect(id).await.unwrap().unwrap();
        assert!(matches!(
            p.evidence,
            Evidence::Sent(Receipt { anchor: None, .. })
        ));
        let src = Proof::default();
        let step = d.review_held(id, &src).await.unwrap();
        let called = src.0.load(Ordering::Relaxed);
        assert_eq!((step, called), (Step::Delivered, 1));
        let p = d.ledger.inspect(id).await.unwrap().unwrap();
        assert!(p.linked && p.sends == 1 && p.reviews.len() == 1);
        assert_eq!(d.review_held(id, &src).await.unwrap(), Step::Idle);
    }
}

#[tokio::test]
async fn pending_second_message_never_falls_back_to_the_first_session() {
    let f = Fixture::new();
    let one = message(example!("outbox-message"));
    let two = message(example!("outbox-reminder"));
    assert_eq!(one.ordering_key(), two.ordering_key());
    assert_ne!(one.session_id, two.session_id);
    let mut reply = example!("thread-reply");
    reply["session_id"] = json!(&one.session_id);
    reply["payload"]["reply_to_message_id"] = json!(format!("mock-{}", two.message_id));
    let base = f.start().await;
    let d = f.dispatcher(MockColink(f.bucket()));
    f.queue.seed_output(&one).await.unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Delivered);
    f.queue.seed_output(&two).await.unwrap();
    let broken = Dispatcher {
        ledger: LedgerStore {
            instance: d.ledger.instance.clone(),
            bucket: fault(&f, 2),
        },
        config: DispatchConfig::new(d.ledger.instance.clone()),
        channel: d.channel.clone(),
        routes: d.routes.clone(),
        correlation: Bindings(f.bucket()),
        outbox: d.outbox.clone(),
    };
    assert_eq!(broken.step().await.unwrap(), Step::Held);
    let receipt = d.channel.reconcile(&two).await.unwrap();
    assert_eq!(receipt.remote_id, reply["payload"]["reply_to_message_id"]);
    assert_eq!(post(&base, &reply, 503).await["code"], "anchor_pending");
    assert!(f.queue.events().await.unwrap().is_empty());
    let mut previous = reply.clone();
    previous["event_id"] = json!("known");
    previous["payload"]["reply_to_message_id"] = json!(format!("mock-{}", one.message_id));
    post(&base, &previous, 202).await;
    assert_eq!(
        d.reconcile_held(&two.message_id).await.unwrap(),
        Step::Delivered
    );
    assert_eq!(post(&base, &reply, 409).await["code"], "session_conflict");
    reply["session_id"] = json!(two.session_id);
    assert_eq!(post(&base, &reply, 202).await["duplicate"], false);
}

#[tokio::test]
async fn instance_miswiring_leaves_both_partitions_untouched() {
    let f = Fixture::new();
    let other = Instance {
        tenant_id: "tenant-B".into(),
        agent_id: "agent-a".into(),
    };
    let q = Queues::new(f.bucket(), other.clone());
    let url = f
        .server(q.clone(), WorkerSignal::default(), ServerConfig::default())
        .await;
    post(&url, &example!("async-mention"), 503).await;
    assert!(f.queue.events().await.unwrap().is_empty());
    assert!(q.events().await.unwrap().is_empty());
    let mut m = message(example!("outbox-reminder"));
    m.delivery_metadata.tenant_id = other.tenant_id;
    q.seed_output(&m).await.unwrap();
    let mut d = f.dispatcher(MockColink(f.bucket()));
    d.outbox = q.clone();
    assert!(d.step().await.is_err());
    assert!(d.reconcile_held(&m.message_id).await.is_err());
    assert_eq!(q.rows().await.unwrap()[0].status, Status::Pending);
}
struct CancelAtReserve(Bindings<FileBucket>, Queues);
impl ReplyRegistry for CancelAtReserve {
    async fn track_message(&self, d: &Delivery, pending: bool) -> Result<(), ResolveError> {
        self.0.track_message(d, pending).await
    }
    async fn reserve_card(&self, a: &Anchor, id: &str, b: &Binding) -> Result<(), ResolveError> {
        self.0.reserve_card(a, id, b).await?;
        self.1
            .revise_approval(
                &b.target.session_id,
                b.target.call_id.as_ref().unwrap(),
                None,
            )
            .await
            .unwrap();
        Ok(())
    }
    async fn bind(&self, a: Anchor, b: Binding) -> Result<(), ResolveError> {
        self.0.bind(a, b).await
    }
}
#[tokio::test]
async fn cancelled_after_precheck_never_posts_card() {
    let f = Fixture::new();
    let m = card();
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    let d = Dispatcher {
        correlation: CancelAtReserve(d.correlation, f.queue.clone()),
        config: d.config,
        channel: d.channel,
        ledger: d.ledger,
        routes: d.routes,
        outbox: d.outbox,
    };
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    assert!(d.channel.reconcile(&m).await.is_err());
    assert!(matches!(
        d.routes.check(&m).await,
        Err(RouteError::Denied("approval_not_pending"))
    ));
}

struct Removed;
impl RouteCheck for Removed {
    async fn check(&self, _: &Message) -> Result<(), RouteError> {
        Err(RouteError::Target(TargetLoss::BotRemoved))
    }
}
#[tokio::test]
async fn removed_bot_generates_feedback() {
    let f = Fixture::new();
    post(&f.start().await, &example!("followup-fire"), 202).await;
    assert!(worker_step(&f.queue).await.unwrap());
    let d = f.dispatcher(MockColink(f.bucket()));
    let d = Dispatcher {
        correlation: d.correlation,
        config: d.config,
        channel: d.channel,
        ledger: d.ledger,
        routes: Removed,
        outbox: d.outbox,
    };
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    assert_eq!(
        f.queue.rows().await.unwrap()[0].status,
        Status::Dead("bot_removed".into())
    );
    assert_eq!(
        f.queue.pending_feedback("agent-a", 10).await.unwrap()[0].reason,
        "bot_removed"
    );
}

#[derive(Clone)]
struct SlowCas(FileBucket, Arc<AtomicUsize>);
impl Bucket for SlowCas {
    async fn read(&self, key: &str) -> Result<Option<Object>, StoreError> {
        self.0.read(key).await
    }
    async fn compare_exchange(
        &self,
        key: &str,
        expected: Option<&str>,
        bytes: Vec<u8>,
    ) -> Result<bool, StoreError> {
        if self.1.fetch_add(1, Ordering::Relaxed) == 2 {
            tokio::time::sleep(Duration::from_millis(1500)).await;
        }
        self.0.compare_exchange(key, expected, bytes).await
    }
}
struct SlowSuccess(MockColink);
impl Connector for SlowSuccess {
    type Error = Failure;
    async fn deliver(&self, m: &Message) -> Result<Receipt, Failure> {
        tokio::time::sleep(Duration::from_millis(500)).await;
        self.0.deliver(m).await
    }
}
impl Channel for SlowSuccess {}
#[tokio::test]
async fn outer_timeout_preserves_success_for_query_free_recovery() {
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(SlowSuccess(MockColink(f.bucket())));
    let mut d = Dispatcher {
        ledger: LedgerStore {
            instance: d.ledger.instance,
            bucket: SlowCas(f.bucket(), Arc::default()),
        },
        config: d.config,
        routes: d.routes,
        channel: d.channel,
        correlation: d.correlation,
        outbox: d.outbox,
    };
    d.config.io_timeout = Duration::from_millis(1000);
    d.config.channel_timeout = Duration::from_millis(1000);
    d.config.attempt_timeout = Duration::from_millis(1200);
    d.config.validate(d.outbox.lease).unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Held);
    assert!(d.channel.0.reconcile(&m).await.is_ok());
    assert_eq!(
        d.reconcile_held(&m.message_id).await.unwrap(),
        Step::Delivered
    );
    let p = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
    assert!(p.linked && p.sends == 1);
}
#[tokio::test]
async fn reject_timer_control_fields_before_normalization() {
    let f = Fixture::new();
    let mut input = example!("followup-fire");
    input["source_metadata"]["policy_version"] = json!(123);
    input["source_metadata"]["call_id"] = json!("call-x");
    post(&f.start().await, &input, 400).await;
    assert!(f.queue.events().await.unwrap().is_empty());
}
#[test]
fn ordering_checks_later_inflight_or_abandoned_messages() {
    use always_on_agent::dispatcher::ordering::{Candidate, Position, eligible};
    let result = eligible([
        Candidate {
            id: 1,
            position: Position::Ready,
            urgent: false,
        },
        Candidate {
            id: 2,
            position: Position::Blocked,
            urgent: true,
        },
    ]);
    assert_eq!(result, None);
    assert_eq!(
        eligible([
            Candidate {
                id: 1,
                position: Position::Ready,
                urgent: false
            },
            Candidate {
                id: 2,
                position: Position::Recover,
                urgent: true
            }
        ]),
        Some(2)
    );
}
struct OnlyLast(AtomicUsize);
impl FeedbackSink for OnlyLast {
    type Error = ();
    async fn report(&self, row: &Feedback) -> Result<(), ()> {
        self.0.fetch_add(1, Ordering::Relaxed);
        if row.timer_id == "timer-32" {
            Ok(())
        } else {
            Err(())
        }
    }
}
#[tokio::test]
async fn persistent_feedback_errors_allow_next_page() {
    let f = Fixture::new();
    let base = f.start().await;
    let mut d = f.dispatcher(MockColink(f.bucket()));
    d.routes.channel = "revoked".into();
    for n in 0..33 {
        let mut v = example!("followup-fire");
        v["event_id"] = json!(format!("timer-{n}"));
        v["payload"]["timer_id"] = v["event_id"].clone();
        post(&base, &v, 202).await;
        assert!(worker_step(&f.queue).await.unwrap());
        assert_eq!(d.step().await.unwrap(), Step::Dead);
    }
    let sink = OnlyLast(AtomicUsize::default());
    assert_eq!(d.flush_feedback(&sink).await.unwrap(), 0);
    assert_eq!(d.flush_feedback(&sink).await.unwrap(), 1);
    let pending = f.queue.pending_feedback("agent-a", 100).await.unwrap();
    assert_eq!(pending.len(), 32);
    assert_eq!(sink.0.load(Ordering::Relaxed), 33);
    assert!(!pending.iter().any(|r| r.timer_id == "timer-32"));
}

use always_on_agent::{
    async_delivery::inbox::InboxConsumer,
    async_delivery::outbox::{
        Dependency, OutboxWriter, OutputContext, Priority, WorkerContent, WorkerOutput,
    },
    lakebase::{LakeBase, Transaction},
};
async fn finish_with(
    f: &Fixture,
    session: &str,
    content: WorkerContent,
    new_chat: Option<&str>,
) -> Result<(), always_on_agent::mock::SettlementError> {
    let claim = f.queue.claim("agent-a").await.unwrap().unwrap();
    let e = &claim.events[0];
    let mut route: always_on_agent::delivery::Route =
        serde_json::from_slice(&e.source_metadata).unwrap();
    if let Some(chat) = new_chat {
        route.conversation_id = chat.into();
    }
    let out = WorkerOutput {
        context: OutputContext {
            agent_id: e.agent_id.clone(),
            session_id: session.into(),
            message_id: "worker-output".into(),
            delivery_metadata: route,
            trace_id: e.trace_id.clone(),
        },
        priority: Priority::Normal,
        dependency: Dependency::Unspecified,
        content,
    };
    let mut tx = f.queue.begin().await.unwrap();
    OutboxWriter::enqueue(&f.queue, &mut tx, out).await.unwrap();
    f.queue.complete(&mut tx, &claim).await.unwrap();
    tx.commit().await
}
#[tokio::test]
async fn approval_resumption_keeps_timer_provenance() {
    let f = Fixture::new();
    let base = f.start().await;
    post(&base, &example!("schedule-fire"), 202).await;
    let m = card();
    finish_with(
        &f,
        "new-fire-session",
        WorkerContent::Approval {
            text: "confirm?".into(),
            call_id: "call-6".into(),
            callback_anchor_id: "card-72".into(),
            policy: serde_json::from_slice(&m.payload).unwrap(),
        },
        None,
    )
    .await
    .unwrap();
    let mut d = f.dispatcher(MockColink(f.bucket()));
    assert_eq!(d.step().await.unwrap(), Step::Delivered);
    post(&base, &example!("approval-reply"), 202).await;
    worker_step(&f.queue).await.unwrap();
    d.routes.channel = "revoked".into();
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    let rows = f.queue.rows().await.unwrap();
    assert_eq!(rows[1].message.session_id, "new-fire-session");
    assert_eq!(rows[1].status, Status::Dead("binding_disabled".into()));
    assert_eq!(
        f.queue.pending_feedback("agent-a", 10).await.unwrap()[0].timer_id,
        "schedule-15"
    );
}
#[tokio::test]
async fn mismatched_worker_output_rolls_back() {
    for (session, chat) in [
        ("other-session", None),
        ("session-chat-01", Some("other-chat")),
    ] {
        let f = Fixture::new();
        post(&f.start().await, &example!("async-mention"), 202).await;
        let output = WorkerContent::Final {
            text: "reply".into(),
            artifact_ref: None,
        };
        assert!(finish_with(&f, session, output, chat).await.is_err());
        assert!(f.queue.rows().await.unwrap().is_empty());
    }
}

#[tokio::test]
async fn terminal_timer_failure_releases_execution_slot() {
    let f = Fixture::new();
    let url = f.start().await;
    post(&url, &example!("async-mention"), 202).await;
    post(&url, &example!("followup-fire"), 202).await;
    use always_on_agent::async_delivery::inbox::ExecutionFailure;
    let c = f.queue.claim("agent-a").await.unwrap().unwrap();
    assert_eq!(c.events[0].event_id, "followup-41");
    f.queue
        .fail(&c, ExecutionFailure::ExecutionRejected)
        .await
        .unwrap();
    assert_eq!(
        f.queue.failure(&c.source_keys[0]).await.unwrap(),
        Some(ExecutionFailure::ExecutionRejected)
    );
    assert_eq!(
        f.queue.claim("agent-a").await.unwrap().unwrap().events[0].event_id,
        "im-11"
    );
}
#[tokio::test]
async fn approval_control_fields_rejected() {
    let f = Fixture::new();
    let m = card();
    f.queue.seed_output(&m).await.unwrap();
    assert_eq!(
        f.dispatcher(MockColink(f.bucket())).step().await.unwrap(),
        Step::Delivered
    );
    let mut v = example!("approval-reply");
    v["payload"]["session_id"] = json!("wrong-session");
    v["payload"]["call_id"] = json!("wrong-call");
    v["payload"]["authorized_approvers"] = json!(["someone-else"]);
    post(&f.start().await, &v, 400).await;
    assert!(f.queue.events().await.unwrap().is_empty());
}

#[tokio::test]
async fn shutdown_parks_receipt_before_forced_abort() {
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    let writes = Arc::new(AtomicUsize::default());
    let mut cfg = d.config;
    cfg.drain_timeout = Duration::from_millis(900);
    let owner = Arc::new(Dispatcher {
        ledger: LedgerStore {
            instance: d.ledger.instance,
            bucket: SlowCas(f.bucket(), writes.clone()),
        },
        config: cfg,
        channel: d.channel,
        correlation: d.correlation,
        outbox: d.outbox,
        routes: d.routes,
    });
    tokio::time::timeout(
        Duration::from_secs(8),
        owner.run(async move {
            while writes.load(Ordering::Relaxed) < 3 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        f.queue.rows().await.unwrap()[0].status,
        Status::Held("receipt_store_failed".into())
    );
    let restarted = f.dispatcher(Partial);
    assert_eq!(
        restarted.reconcile_held(&m.message_id).await.unwrap(),
        Step::Delivered
    );
    assert_eq!(
        restarted
            .ledger
            .inspect(&m.message_id)
            .await
            .unwrap()
            .unwrap()
            .sends,
        1
    );
}

#[tokio::test]
async fn separate_registration_domains_and_gateway_namespaces_do_not_collide() {
    let f = Fixture::new();
    let base = f.start().await;
    for event in [example!("async-mention"), example!("followup-fire")] {
        for (domain, duplicate) in [("a", false), ("b", false), ("a", true)] {
            let r = request(&base, &event)
                .header("x-mock-domain", domain)
                .send()
                .await
                .unwrap();
            assert_eq!(r.status(), 202);
            assert_eq!(r.json::<Value>().await.unwrap()["duplicate"], duplicate);
        }
    }
    assert_eq!(f.queue.events().await.unwrap().len(), 4);
    for _ in 0..4 {
        assert!(worker_step(&f.queue).await.unwrap())
    }
    let rows = f.queue.rows().await.unwrap();
    assert_eq!(rows.len(), 4);
    assert_ne!(rows[0].message.session_id, rows[1].message.session_id);
}

#[tokio::test]
async fn ordinary_retry_releases_only_its_own_registration() {
    use always_on_agent::async_delivery::outbox::OutboxConsumer;
    use always_on_agent::correlation::ReplyLookup;
    let f = Fixture::new();
    let first = message(example!("outbox-message"));
    f.queue.seed_output(&first).await.unwrap();
    let registry = Bindings(f.bucket());
    let d = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    let mut second = d.clone();
    second.message.message_id = "second".into();
    let missing = Anchor {
        scope: first.ordering_key(),
        channel: "colink".into(),
        anchor_id: "miss".into(),
    };
    registry.track_message(&d, true).await.unwrap();
    registry.track_message(&second, true).await.unwrap();
    registry.track_message(&d, false).await.unwrap();
    assert!(matches!(
        registry.resolve(&missing, false, true).await,
        Err(ResolveError::Pending)
    ));
    registry.track_message(&second, false).await.unwrap();
    assert!(matches!(
        registry.resolve(&missing, false, true).await,
        Err(ResolveError::Missing)
    ));
}

#[tokio::test]
async fn sender_notification_inherits_timer_and_rejects_target_swap() {
    use always_on_agent::async_delivery::outbox::{Notification, NotificationWriter};
    let f = Fixture::new();
    let input = example!("followup-fire");
    post(&f.start().await, &input, 202).await;
    let c = f.queue.claim("agent-a").await.unwrap().unwrap();
    let mut n = Notification {
        source_key: c.source_keys[0].clone(),
        context: OutputContext {
            agent_id: "agent-a".into(),
            session_id: "new-session".into(),
            message_id: "notice".into(),
            delivery_metadata: serde_json::from_value(input["source_metadata"].clone()).unwrap(),
            trace_id: "trace".into(),
        },
        text: "working".into(),
    };
    n.context.delivery_metadata.thread_id = None;
    assert!(f.queue.send(n.clone()).await.is_err());
    n.context.delivery_metadata.thread_id = Some("thread-3".into());
    f.queue.send(n).await.unwrap();
    let mut d = f.dispatcher(MockColink(f.bucket()));
    d.routes.bot = "replaced".into();
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    assert_eq!(
        f.queue.pending_feedback("agent-a", 1).await.unwrap()[0].timer_id,
        "followup-41"
    );
}

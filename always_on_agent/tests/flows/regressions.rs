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
    async fn renew_message(&self, d: &Delivery) -> Result<Option<SystemTime>, ResolveError> {
        self.0.renew_message(d).await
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
    session: Option<&str>,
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
            session_id: session.unwrap_or(&claim.execution_session_id).into(),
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
        None,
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
    assert_eq!(rows[1].message.session_id, rows[0].message.session_id);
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
        assert!(finish_with(&f, Some(session), output, chat).await.is_err());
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
    use always_on_agent::async_delivery::outbox::NotificationWriter;
    let f = Fixture::new();
    let input = example!("followup-fire");
    post(&f.start().await, &input, 202).await;
    let c = f.queue.claim("agent-a").await.unwrap().unwrap();
    let mut n = notice(&c);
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

#[tokio::test]
async fn held_thread_wait_is_bounded_and_never_resolves_a_different_session() {
    use always_on_agent::correlation::ReplyLookup;
    async fn check(same_session: bool) {
        let f = Fixture::new();
        let first = message(example!("outbox-message"));
        let mut next = message(example!("outbox-reminder"));
        if same_session {
            next.session_id = first.session_id.clone();
        }
        let sent = f.dispatcher(MockColink(f.bucket()));
        f.queue.seed_output(&first).await.unwrap();
        assert_eq!(sent.step().await.unwrap(), Step::Delivered);
        let exact = sent
            .channel
            .reconcile(&first)
            .await
            .unwrap()
            .anchor
            .unwrap();
        let missing = Anchor {
            anchor_id: "unregistered".into(),
            ..exact.clone()
        };
        f.queue.seed_output(&next).await.unwrap();
        let mut d = f.dispatcher(Partial);
        d.outbox.lease = Duration::from_secs(1);
        d.config.renew_every = Duration::from_millis(100);
        assert_eq!(d.step().await.unwrap(), Step::Held);
        assert!(matches!(
            d.correlation.resolve(&missing, false, true).await,
            Err(ResolveError::Pending)
        ));
        tokio::time::sleep(d.outbox.lease).await;
        // 定期核对没有补齐锚点，不能无限延长期限。已登记的精确命中仍然有效。
        assert_eq!(
            d.reconcile_held(&next.message_id).await.unwrap(),
            Step::Held
        );
        let lookup = Bindings(f.bucket());
        assert_eq!(
            lookup
                .resolve(&exact, false, true)
                .await
                .unwrap()
                .target
                .session_id,
            first.session_id
        );
        let resolved = lookup.resolve(&missing, false, true).await;
        if same_session {
            assert_eq!(resolved.unwrap().target.session_id, first.session_id);
        } else {
            assert!(matches!(resolved, Err(ResolveError::Conflict)));
        }
    }
    tokio::join!(check(true), check(false));
}

// 精确读返回旧快照前，另一进程刚好完成绑定并撤销预留。无须靠 sleep 制造竞争。
#[derive(Clone)]
struct FinishDuringLookup {
    store: FileBucket,
    delivery: Delivery,
    anchor: Anchor,
    first: Arc<std::sync::atomic::AtomicBool>,
}
impl Bucket for FinishDuringLookup {
    async fn read(&self, key: &str) -> Result<Option<Object>, StoreError> {
        let old = self.store.read(key).await?;
        if self.first.swap(false, Ordering::SeqCst) {
            assert!(old.is_none());
            let registry = Bindings(self.store.clone());
            registry
                .bind(
                    self.anchor.clone(),
                    Binding {
                        target: always_on_agent::correlation::ReplyTarget {
                            agent_id: self.delivery.message.agent_id.clone(),
                            session_id: self.delivery.message.session_id.clone(),
                            call_id: None,
                        },
                        policy: None,
                    },
                )
                .await
                .unwrap();
            registry.track_message(&self.delivery, false).await.unwrap();
        }
        Ok(old)
    }
    async fn compare_exchange(
        &self,
        _: &str,
        _: Option<&str>,
        _: Vec<u8>,
    ) -> Result<bool, StoreError> {
        panic!("lookup must be read-only")
    }
}

#[tokio::test]
async fn exact_binding_completed_during_lookup_wins_over_ambiguous_thread() {
    use always_on_agent::{async_delivery::outbox::OutboxConsumer, correlation::ReplyLookup};
    let f = Fixture::new();
    let first = message(example!("outbox-message"));
    let next = message(example!("outbox-reminder"));
    assert_ne!(first.session_id, next.session_id);
    let d = f.dispatcher(MockColink(f.bucket()));
    f.queue.seed_output(&first).await.unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Delivered);
    f.queue.seed_output(&next).await.unwrap();
    let delivery = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    d.correlation.track_message(&delivery, true).await.unwrap();
    let anchor = Anchor {
        scope: next.ordering_key(),
        channel: "colink".into(),
        anchor_id: "remote-B".into(),
    };
    let lookup = Bindings(FinishDuringLookup {
        store: f.bucket(),
        delivery,
        anchor: anchor.clone(),
        first: Arc::new(std::sync::atomic::AtomicBool::new(true)),
    });
    assert_eq!(
        lookup
            .resolve(&anchor, false, true)
            .await
            .unwrap()
            .target
            .session_id,
        next.session_id
    );
}

#[tokio::test]
async fn unthreaded_reply_waits_for_exact_registration_and_never_guesses_a_session() {
    let f = Fixture::new();
    let mut output = example!("outbox-message");
    output["delivery_metadata"]["thread_id"] = Value::Null;
    output["payload"] = json!({"text":"hello"});
    let m = message(output);
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    // 成功外发后模拟 Ledger 回执落盘故障，直到只读核对完成才有精确回链。
    let broken = Dispatcher {
        config: DispatchConfig::new(f.platform.instance.clone()),
        ledger: LedgerStore {
            instance: f.platform.instance.clone(),
            bucket: fault(&f, 2),
        },
        channel: d.channel.clone(),
        routes: d.routes.clone(),
        outbox: d.outbox.clone(),
        correlation: d.correlation.clone(),
    };
    assert_eq!(broken.step().await.unwrap(), Step::Held);
    let base = f.start().await;
    let mut reply = example!("thread-reply");
    reply["source_metadata"]["thread_id"] = Value::Null;
    reply["payload"]["reply_to_message_id"] =
        json!(d.channel.reconcile(&m).await.unwrap().remote_id);
    let err = post(&base, &reply, 503).await;
    assert_eq!(err["code"], "anchor_pending");
    assert_eq!(err["retryable"], true);
    assert_eq!(
        d.reconcile_held(&m.message_id).await.unwrap(),
        Step::Delivered
    );
    assert_eq!(post(&base, &reply, 202).await["duplicate"], false);
    reply["event_id"] = json!("unknown-anchor");
    reply["payload"]["reply_to_message_id"] = json!("missing");
    post(&base, &reply, 409).await;
}

fn notice(
    claim: &always_on_agent::async_delivery::inbox::Claim,
) -> always_on_agent::async_delivery::outbox::Notification {
    let event = &claim.events[0];
    always_on_agent::async_delivery::outbox::Notification {
        source_key: claim.source_keys[0].clone(),
        lease_id: claim.lease_id.clone(),
        context: OutputContext {
            agent_id: claim.agent_id.clone(),
            session_id: claim.execution_session_id.clone(),
            message_id: "progress".into(),
            delivery_metadata: serde_json::from_slice(&event.source_metadata).unwrap(),
            trace_id: event.trace_id.clone(),
        },
        text: "working".into(),
    }
}

#[tokio::test]
async fn requeued_event_rejects_late_notices_but_keeps_accepted_replays_idempotent() {
    use always_on_agent::async_delivery::{
        inbox::ExecutionFailure,
        outbox::{NotificationWriter, WriteError},
    };
    let f = Fixture::new();
    post(&f.start().await, &example!("async-mention"), 202).await;
    let first = f.queue.claim("agent-a").await.unwrap().unwrap();
    let accepted = notice(&first);
    f.queue.send(accepted.clone()).await.unwrap();
    f.queue
        .fail(&first, ExecutionFailure::RetryAt(SystemTime::now()))
        .await
        .unwrap();
    let mut late = notice(&first);
    late.context.message_id = "late".into();
    assert!(matches!(
        f.queue.send(late.clone()).await,
        Err(WriteError::Invalid)
    ));
    let second = f.queue.claim("agent-a").await.unwrap().unwrap();
    assert_eq!(first.source_keys, second.source_keys);
    assert_ne!(first.lease_id, second.lease_id);
    assert!(matches!(
        f.queue.send(late.clone()).await,
        Err(WriteError::Invalid)
    ));
    f.queue.send(accepted.clone()).await.unwrap();
    f.queue.send(notice(&second)).await.unwrap();
    let mut changed = accepted;
    changed.text = "changed".into();
    assert!(matches!(
        f.queue.send(changed).await,
        Err(WriteError::Conflict)
    ));
    assert_eq!(f.queue.rows().await.unwrap().len(), 1);
    late.lease_id = second.lease_id;
    f.queue.send(late).await.unwrap();
    assert_eq!(f.queue.rows().await.unwrap().len(), 2);
}

#[tokio::test]
async fn timer_session_is_bound_before_notification_and_survives_reclaim_and_restart() {
    use always_on_agent::async_delivery::{
        inbox::ExecutionFailure,
        outbox::{NotificationWriter, WriteError},
    };
    for input in [example!("followup-fire"), example!("schedule-fire")] {
        let f = Fixture::new();
        post(&f.start().await, &input, 202).await;
        let first = f.queue.claim("agent-a").await.unwrap().unwrap();
        assert!(first.events[0].kind.session_id().is_none());
        let mut wrong = notice(&first);
        wrong.context.session_id = "injected-session".into();
        assert!(matches!(
            f.queue.send(wrong).await,
            Err(WriteError::Invalid)
        ));
        f.queue.send(notice(&first)).await.unwrap();
        f.queue
            .fail(&first, ExecutionFailure::RetryAt(SystemTime::now()))
            .await
            .unwrap();
        let q = Queues::new(f.bucket(), f.platform.instance.clone());
        let next = q.claim("agent-a").await.unwrap().unwrap();
        assert_eq!(next.execution_session_id, first.execution_session_id);
        assert_ne!(next.lease_id, first.lease_id);
        let mut context = notice(&next).context;
        context.message_id = "reminder".into();
        for valid in [false, true] {
            let mut out = WorkerOutput {
                context: context.clone(),
                content: WorkerContent::Reminder {
                    text: "result".into(),
                },
                priority: Priority::Normal,
                dependency: Dependency::Unspecified,
            };
            if !valid {
                out.context.session_id = "unrelated".into();
            }
            let mut tx = q.begin().await.unwrap();
            OutboxWriter::enqueue(&q, &mut tx, out).await.unwrap();
            q.complete(&mut tx, &next).await.unwrap();
            let result = tx.commit().await;
            if valid {
                result.unwrap();
            } else {
                assert!(matches!(
                    result,
                    Err(always_on_agent::mock::SettlementError::Output(
                        WriteError::Invalid
                    ))
                ));
                assert_eq!(q.rows().await.unwrap().len(), 1);
            }
        }
        let rows = q.rows().await.unwrap();
        assert_eq!(rows.len(), 2);
        assert!(
            rows.iter()
                .all(|r| r.message.session_id == first.execution_session_id)
        );
        assert!(q.events().await.unwrap()[0].kind.session_id().is_none());
    }
}

// 渠道已经接受消息，用户可立即引用。由测试控制回执何时交回 Dispatcher。
struct DelayedReceipt {
    platform: MockColink,
    accepted: tokio::sync::Notify,
    release: tokio::sync::Notify,
}
impl Connector for DelayedReceipt {
    type Error = Failure;
    async fn deliver(&self, m: &Message) -> Result<Receipt, Failure> {
        let receipt = self.platform.deliver(m).await?;
        self.accepted.notify_one();
        self.release.notified().await;
        Ok(receipt)
    }
}
impl Channel for DelayedReceipt {}

#[tokio::test]
async fn active_heartbeat_keeps_replies_retryable_until_delayed_receipt_is_linked() {
    async fn check(threaded: bool) {
        let f = Fixture::new();
        let url = f.start().await;
        let channel = MockColink(f.bucket());
        let mut reminder = example!("outbox-reminder");
        let mut reply = example!("thread-reply");
        if threaded {
            let first = message(example!("outbox-message"));
            f.queue.seed_output(&first).await.unwrap();
            assert_eq!(
                f.dispatcher(channel.clone()).step().await.unwrap(),
                Step::Delivered
            );
        } else {
            reminder["delivery_metadata"]["thread_id"] = Value::Null;
            reply["source_metadata"]["thread_id"] = Value::Null;
        }
        let m = message(reminder);
        f.queue.seed_output(&m).await.unwrap();
        let mut d = f.dispatcher(DelayedReceipt {
            platform: channel,
            accepted: Default::default(),
            release: Default::default(),
        });
        d.outbox.lease = Duration::from_millis(600);
        d.config.renew_every = Duration::from_millis(100);
        let inspect = async {
            tokio::time::timeout(Duration::from_secs(5), d.channel.accepted.notified())
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(1050)).await;
            let row = f.queue.rows().await.unwrap().pop().unwrap();
            assert!(matches!(row.status,Status::Sending {until,..} if until > SystemTime::now()));
            reply["session_id"] = json!(m.session_id);
            reply["payload"]["reply_to_message_id"] =
                json!(d.channel.platform.reconcile(&m).await.unwrap().remote_id);
            let err = post(&url, &reply, 503).await;
            assert_eq!(err["code"], "anchor_pending");
            assert_eq!(err["retryable"], true);
            assert!(f.queue.events().await.unwrap().is_empty());
            d.channel.release.notify_one();
        };
        let (step, ()) = tokio::join!(d.step(), inspect);
        assert_eq!(step.unwrap(), Step::Delivered);
        assert_eq!(post(&url, &reply, 202).await["duplicate"], false);
    }
    tokio::join!(check(true), check(false));
}

#[tokio::test]
async fn stale_or_reconciliation_heartbeats_cannot_extend_or_recreate_reservations() {
    use always_on_agent::{async_delivery::outbox::OutboxConsumer, correlation::ReplyLookup};
    let f = Fixture::new();
    let registry = Bindings(f.bucket());
    let m = message(example!("outbox-reminder"));
    let a = Anchor {
        scope: m.ordering_key(),
        channel: "colink".into(),
        anchor_id: "missing".into(),
    };
    f.queue.seed_output(&m).await.unwrap();
    let old = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    f.queue
        .retry(&old, SystemTime::now(), "handoff")
        .await
        .unwrap();
    let current = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    let mut initial = current.clone();
    initial.lease.expires_at = SystemTime::now() + Duration::from_millis(600);
    registry.track_message(&initial, true).await.unwrap();
    let mut held = current.clone();
    held.reconcile_only = true;
    let mut different = current.clone();
    different.message.session_id = "other".into();
    for late in [&old, &held, &different] {
        assert_eq!(registry.renew_message(late).await.unwrap(), None);
    }
    // 三个不适用的续租请求都没有延长初始窗口。
    tokio::time::sleep(Duration::from_millis(650)).await;
    assert!(matches!(
        registry.resolve(&a, false, true).await,
        Err(ResolveError::Missing)
    ));
    assert_eq!(
        registry.renew_message(&current).await.unwrap(),
        Some(current.lease.expires_at)
    );
    assert!(matches!(
        registry.resolve(&a, false, true).await,
        Err(ResolveError::Pending)
    ));
    registry.track_message(&current, false).await.unwrap();
    assert_eq!(registry.renew_message(&current).await.unwrap(), None);
    assert!(matches!(
        registry.resolve(&a, false, true).await,
        Err(ResolveError::Missing)
    ));
}

// 只延迟指定的首次条件写或线程摘要读取，队列、账本和其余回链操作继续正常运行。
#[derive(Clone)]
struct SlowRegistration {
    inner: FileBucket,
    write_delay: Duration,
    summary_delay: Duration,
    writes: Arc<AtomicUsize>,
    summaries: Arc<AtomicUsize>,
    missed: Arc<AtomicUsize>,
    fourth_miss: Arc<tokio::sync::Notify>,
}

impl Bucket for SlowRegistration {
    async fn read(&self, key: &str) -> Result<Option<Object>, StoreError> {
        let snapshot = self.inner.read(key).await?;
        if !self.write_delay.is_zero()
            && self.writes.load(Ordering::Relaxed) == 1
            && self.missed.fetch_add(1, Ordering::Relaxed) == 3
        {
            self.fourth_miss.notify_one();
        }
        if snapshot
            .as_ref()
            .is_some_and(|obj| obj.bytes.starts_with(br#"{"Unique":"#))
            && self.summaries.fetch_add(1, Ordering::Relaxed) == 0
            && !self.summary_delay.is_zero()
        {
            tokio::time::sleep(self.summary_delay).await;
        }
        Ok(snapshot)
    }

    async fn compare_exchange(
        &self,
        key: &str,
        expected: Option<&str>,
        bytes: Vec<u8>,
    ) -> Result<bool, StoreError> {
        if self.writes.fetch_add(1, Ordering::Relaxed) == 0 && !self.write_delay.is_zero() {
            tokio::time::sleep(self.write_delay).await;
            // Windows 文件写入耗时会漂移。让第 4 次心跳先读到空槽，避免恰好在发出前补上预留。
            tokio::time::timeout(Duration::from_secs(2), self.fourth_miss.notified())
                .await
                .unwrap();
        }
        self.inner.compare_exchange(key, expected, bytes).await
    }
}

async fn reply_during_registration(lease_ms: u64, renew_ms: u64, write_ms: u64, read_ms: u64) {
    let f = Fixture::new();
    let first = message(example!("outbox-message"));
    let next = message(example!("outbox-reminder"));
    assert_eq!(first.ordering_key(), next.ordering_key());
    assert_ne!(first.session_id, next.session_id);
    let platform = MockColink(f.bucket());
    f.queue.seed_output(&first).await.unwrap();
    assert_eq!(
        f.dispatcher(platform.clone()).step().await.unwrap(),
        Step::Delivered
    );
    f.queue.seed_output(&next).await.unwrap();
    let slow = SlowRegistration {
        inner: f.bucket(),
        write_delay: Duration::from_millis(write_ms),
        summary_delay: Duration::from_millis(read_ms),
        writes: Arc::default(),
        summaries: Arc::default(),
        missed: Arc::default(),
        fourth_miss: Arc::default(),
    };
    let handler = Handler {
        instance: f.platform.instance.clone(),
        deps: HandlerDependencies {
            inbox: f.queue.clone(),
            correlation: Bindings(slow.clone()),
            wake: WorkerSignal::default(),
        },
    };
    let base = serve(router(handler, f.platform.clone(), ServerConfig::default())).await;
    let mut initial = f.dispatcher(DelayedReceipt {
        platform,
        accepted: Default::default(),
        release: Default::default(),
    });
    initial.outbox.lease = Duration::from_millis(lease_ms);
    initial.config.renew_every = Duration::from_millis(renew_ms);
    let d = Dispatcher {
        correlation: Bindings(slow.clone()),
        config: initial.config,
        ledger: initial.ledger,
        outbox: initial.outbox,
        channel: initial.channel,
        routes: initial.routes,
    };
    let mut reply = example!("thread-reply");
    reply["session_id"] = json!(next.session_id);
    reply["payload"]["reply_to_message_id"] = json!(format!("mock-{}", next.message_id));
    let inspect = async {
        tokio::time::timeout(Duration::from_secs(6), d.channel.accepted.notified())
            .await
            .unwrap();
        let err = post(&base, &reply, 503).await;
        assert_eq!(err["code"], "anchor_pending");
        assert_eq!(err["retryable"], true);
        assert!(f.queue.events().await.unwrap().is_empty());
        assert!(slow.writes.load(Ordering::Relaxed) > 0);
        if read_ms != 0 {
            assert!(slow.summaries.load(Ordering::Relaxed) > 0);
        }
        d.channel.release.notify_one();
    };
    let (step, ()) = tokio::join!(d.step(), inspect);
    assert_eq!(step.unwrap(), Step::Delivered);
    assert_eq!(post(&base, &reply, 202).await["duplicate"], false);
}

#[tokio::test]
async fn reply_during_slow_first_reservation_is_retryable() {
    reply_during_registration(1200, 350, 1450, 0).await;
}

#[tokio::test]
async fn reply_during_slow_summary_read_is_retryable() {
    reply_during_registration(600, 100, 0, 700).await;
}

// 模拟首次条件写返回成功，发送前读回时记录已经丢失。
#[derive(Clone)]
struct LostReservation;

impl Bucket for LostReservation {
    async fn read(&self, _: &str) -> Result<Option<Object>, StoreError> {
        Ok(None)
    }

    async fn compare_exchange(
        &self,
        _: &str,
        _: Option<&str>,
        _: Vec<u8>,
    ) -> Result<bool, StoreError> {
        Ok(true)
    }
}

#[tokio::test]
async fn lost_reservation_before_send_preserves_send_budget() {
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    let d = Dispatcher {
        correlation: Bindings(LostReservation),
        config: d.config,
        channel: d.channel,
        ledger: d.ledger,
        routes: d.routes,
        outbox: d.outbox,
    };
    assert!(matches!(
        d.step().await,
        Err(always_on_agent::dispatcher::DispatchError::Correlation(
            ResolveError::Missing
        ))
    ));
    assert!(d.channel.reconcile(&m).await.is_err());
    let p = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
    assert_eq!((p.sends, p.evidence), (0, Evidence::Prepared));
}

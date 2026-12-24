use super::*;
use always_on_agent::{
    async_delivery::outbox::{Feedback, FeedbackSink, OutboxConsumer, RecoveryQueue},
    bucket::{Bucket, Object, StoreError},
    correlation::{Anchor, Binding, ReplyLookup, ReplyRegistry, ReplyTarget, ResolveError},
    dispatcher::{Channel, Connector, Evidence, Failure, Ledger, Receipt, Transition},
    mock::{MockFeedback, worker_step},
};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

#[derive(Default)]
struct Stalled(AtomicUsize);
impl Connector for Stalled {
    type Error = Failure;
    async fn deliver(&self, _: &Message) -> Result<Receipt, Failure> {
        self.0.fetch_add(1, Ordering::Relaxed);
        std::future::pending().await
    }
}
impl Channel for Stalled {
    async fn reconcile(&self, _: &Message) -> Result<Receipt, Failure> {
        // 查询 API 本身拒绝调用，无法证明原发送未成功。
        Err(Failure::Permanent("query_denied"))
    }
}

#[tokio::test]
async fn timed_out_delivery_survives_denied_lookup_and_background_query_only_repairs() {
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let mut d = f.dispatcher(Stalled::default());
    d.config.channel_timeout = Duration::from_millis(500);
    d.config.renew_every = Duration::from_millis(100);
    assert_eq!(d.step().await.unwrap(), Step::Held);
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 1);
    assert_eq!(d.step().await.unwrap(), Step::Idle);
    let held = f.queue.attention("agent-a", 0, 1).await.unwrap();
    assert_eq!(held[0].state, "held");
    assert!(f.queue.attention("other", 0, 1).await.is_err());
    assert!(
        f.queue
            .attention("agent-a", held[0].cursor, 1)
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(d.reconcile_due().await.unwrap(), Step::Idle);
    let mut restarted = f.dispatcher(MockColink(f.bucket()));
    // 原先迟到的成功回执在平台变为可查。
    restarted.channel.deliver(&m).await.unwrap();
    restarted.config.reconcile_interval = Duration::from_millis(20);
    restarted.config.poll_min = Duration::from_millis(20);
    let restarted = Arc::new(restarted);
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(restarted.clone().run(async { stopped.await.unwrap() }));
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            if matches!(
                f.queue.rows().await.unwrap()[0].status,
                always_on_agent::mock::Status::Done
            ) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await
        }
    })
    .await
    .unwrap();
    stop.send(()).unwrap();
    task.await.unwrap();
    let p = restarted
        .ledger
        .inspect(&m.message_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(p.sends, 1);
    assert!(p.linked);
}

struct FailReport;
impl FeedbackSink for FailReport {
    type Error = ();
    async fn report(&self, _: &Feedback) -> Result<(), ()> {
        Err(())
    }
}
#[tokio::test]
async fn disabled_timer_route_is_reported_after_restart_without_reexecuting_the_task() {
    let f = Fixture::new();
    let url = f.start().await;
    let input = example!("followup-fire");
    post(&url, &input, 202).await;
    worker_step(&f.queue).await.unwrap();
    let mut d = f.dispatcher(Stalled::default());
    d.routes.channel = "revoked".into();
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 0);
    d.config.reconcile_interval = Duration::from_millis(100);
    assert_eq!(d.flush_feedback(&FailReport).await.unwrap(), 0);
    let pending = f.queue.pending_feedback("agent-a", 10).await.unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].timer_id, input["payload"]["timer_id"]);
    let sink = MockFeedback(f.bucket());
    sink.report(&pending[0]).await.unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await; // 模拟平台收到后 ACK 丢失
    let restarted = f.dispatcher(MockColink(f.bucket()));
    assert_eq!(restarted.flush_feedback(&sink).await.unwrap(), 1);
    assert_eq!(restarted.flush_feedback(&sink).await.unwrap(), 0);
    assert_eq!(post(&url, &input, 202).await["duplicate"], true);
    assert!(!worker_step(&f.queue).await.unwrap());
    assert_eq!(restarted.step().await.unwrap(), Step::Idle);
    assert_eq!(f.queue.attention("agent-a", 0, 10).await.unwrap().len(), 1);
}

#[derive(Clone)]
pub(super) struct Fault {
    inner: FileBucket,
    writes: Arc<AtomicUsize>,
    fail: usize,
}
impl Bucket for Fault {
    async fn read(&self, key: &str) -> Result<Option<Object>, StoreError> {
        self.inner.read(key).await
    }
    async fn compare_exchange(
        &self,
        key: &str,
        expected: Option<&str>,
        bytes: Vec<u8>,
    ) -> Result<bool, StoreError> {
        if self.writes.fetch_add(1, Ordering::Relaxed) == self.fail {
            return Err(StoreError);
        }
        self.inner.compare_exchange(key, expected, bytes).await
    }
}
pub(super) fn fault(f: &Fixture, n: usize) -> Fault {
    Fault {
        inner: f.bucket(),
        writes: Arc::default(),
        fail: n,
    }
}

#[tokio::test]
async fn broken_thread_summary_never_guesses_and_idempotent_bind_repairs_it() {
    for fail in [1, 2] {
        let f = Fixture::new();
        let registry = Bindings(fault(&f, fail));
        let exact = Anchor {
            scope: "scope".into(),
            channel: "colink".into(),
            anchor_id: "first".into(),
        };
        let missing = Anchor {
            anchor_id: "other".into(),
            ..exact.clone()
        };
        let b = Binding {
            target: ReplyTarget {
                agent_id: "agent-a".into(),
                session_id: "session".into(),
                call_id: None,
            },
            policy: None,
        };
        assert!(matches!(
            registry.bind(exact.clone(), b.clone()).await,
            Err(ResolveError::Store(_))
        ));
        assert!(matches!(
            registry.resolve(&missing, false, true).await,
            Err(ResolveError::Pending)
        ));
        assert_eq!(
            registry.resolve(&exact, false, false).await.is_ok(),
            fail == 2
        );
        registry.bind(exact.clone(), b.clone()).await.unwrap();
        assert!(registry.resolve(&missing, false, true).await.unwrap() == b);
        let mut other = b.clone();
        other.target.session_id = "new".into();
        let second = Anchor {
            anchor_id: "second".into(),
            ..exact.clone()
        };
        registry.bind(second, other).await.unwrap();
        assert!(matches!(
            registry.resolve(&missing, false, true).await,
            Err(ResolveError::Conflict)
        ));
        assert!(registry.resolve(&exact, false, true).await.unwrap() == b);
    }
}

#[tokio::test]
async fn interrupted_link_can_be_completed_without_any_channel_request() {
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    let first = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    let mut a = d.ledger.begin(&first).await.unwrap();
    d.ledger
        .advance(&mut a, Transition::StartSending)
        .await
        .unwrap();
    let receipt = d.channel.deliver(&m).await.unwrap();
    d.ledger
        .advance(&mut a, Transition::Receipt(receipt))
        .await
        .unwrap();
    f.queue
        .retry(&first, SystemTime::now(), "test_interruption")
        .await
        .unwrap();
    let broken = Dispatcher {
        config: d.config,
        ledger: d.ledger,
        channel: Stalled::default(),
        routes: d.routes,
        outbox: d.outbox,
        correlation: Bindings(fault(&f, 2)),
    };
    assert!(broken.step().await.is_err());
    let state = broken.ledger.inspect(&m.message_id).await.unwrap().unwrap();
    assert!(matches!(state.evidence, Evidence::Sent(_)) && !state.linked);
    // 使用 Mock 存储中最后的真实租约模拟临近到期。
    let r = f.queue.rows().await.unwrap().remove(0);
    let always_on_agent::mock::Status::Sending { lease, until } = r.status else {
        panic!()
    };
    let mut q = f.queue.clone();
    q.lease = Duration::from_millis(5);
    let lease = always_on_agent::async_delivery::outbox::Lease {
        id: lease,
        expires_at: until,
        generation: r.generation,
    };
    let current = always_on_agent::async_delivery::outbox::Delivery { lease, ..first };
    q.renew(&current).await.unwrap();
    tokio::time::sleep(Duration::from_millis(20)).await;
    let restarted = f.dispatcher(Stalled::default());
    assert_eq!(restarted.step().await.unwrap(), Step::Delivered);
    assert_eq!(restarted.channel.0.load(Ordering::Relaxed), 0);
    assert_eq!(broken.channel.0.load(Ordering::Relaxed), 0);
    assert!(
        restarted
            .ledger
            .inspect(&m.message_id)
            .await
            .unwrap()
            .unwrap()
            .linked
    );
}

#[tokio::test]
async fn missing_ledger_with_persisted_attempt_is_quarantined() {
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let mut lease = f.queue.claim_next("agent-a").await.unwrap().unwrap();
    lease.attempt_count = 1;
    f.queue
        .retry(&lease, SystemTime::now(), "test_ledger_loss")
        .await
        .unwrap();
    let d = f.dispatcher(Stalled::default());
    assert_eq!(d.step().await.unwrap(), Step::Held);
    assert_eq!(d.reconcile_held(&m.message_id).await.unwrap(), Step::Held);
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn shutdown_is_bounded_even_during_a_stalled_request() {
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let mut d = f.dispatcher(Stalled::default());
    d.config.drain_timeout = Duration::from_millis(50);
    let d = Arc::new(d);
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(d.clone().run(async { stopped.await.unwrap() }));
    tokio::time::timeout(Duration::from_secs(6), async {
        while d.channel.0.load(Ordering::Relaxed) == 0 {
            tokio::time::sleep(Duration::from_millis(10)).await
        }
    })
    .await
    .unwrap();
    stop.send(()).unwrap();
    tokio::time::timeout(Duration::from_secs(2), task)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        d.ledger
            .inspect(&m.message_id)
            .await
            .unwrap()
            .unwrap()
            .evidence,
        Evidence::Sending
    );
}

#[derive(Default)]
struct Refused;
impl Connector for Refused {
    type Error = Failure;
    async fn deliver(&self, _: &Message) -> Result<Receipt, Failure> {
        Err(Failure::Retry("temporary", Duration::ZERO))
    }
}
impl Channel for Refused {}

#[tokio::test]
#[ignore = "real 10/30/60 second backoff across restarts"]
async fn real_backoff_after_restart() {
    use always_on_agent::mock::Status;
    let f = Fixture::new();
    let m = message(example!("outbox-reminder"));
    f.queue.seed_output(&m).await.unwrap();
    let start = std::time::Instant::now();
    for (i, delay) in [10, 30, 60, 0].into_iter().enumerate() {
        let d = f.dispatcher(Refused);
        let before = SystemTime::now();
        let result = d.step().await.unwrap();
        let r = &f.queue.rows().await.unwrap()[0];
        println!(
            "attempt={} elapsed={:.2}s result={result:?}",
            i + 1,
            start.elapsed().as_secs_f64()
        );
        assert_eq!(r.attempts as usize, i + 1);
        if delay == 0 {
            assert_eq!(result, Step::Dead);
            assert!(matches!(r.status, Status::Dead(_)));
            assert_eq!(d.step().await.unwrap(), Step::Idle);
            break;
        }
        assert_eq!(result, Step::Retry);
        let Status::Waiting(at) = r.status else {
            panic!("retry deadline lost")
        };
        assert!(at >= before + Duration::from_secs(delay));
        assert_eq!(d.step().await.unwrap(), Step::Idle);
        while let Ok(remaining) = at.duration_since(SystemTime::now()) {
            tokio::time::sleep(remaining + Duration::from_millis(2)).await
        }
    }
}

#[tokio::test]
async fn ledger_receipt_failure_parks_evidence_in_outbox_and_recovers_without_a_query() {
    let f = Fixture::new();
    let m = card();
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(MockColink(f.bucket()));
    let broken = Dispatcher {
        config: d.config,
        outbox: d.outbox,
        channel: d.channel,
        correlation: d.correlation,
        routes: d.routes,
        ledger: LedgerStore {
            instance: d.ledger.instance,
            bucket: fault(&f, 2),
        },
    };
    assert_eq!(broken.step().await.unwrap(), Step::Held);
    let rows = f.queue.attention("agent-a", 0, 20).await.unwrap();
    assert_eq!(rows[0].reason, "receipt_store_failed");
    assert_eq!(
        broken
            .ledger
            .inspect(&m.message_id)
            .await
            .unwrap()
            .unwrap()
            .evidence,
        Evidence::Sending
    );
    let d = f.dispatcher(Stalled::default());
    assert_eq!(
        d.reconcile_held(&m.message_id).await.unwrap(),
        Step::Delivered
    );
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 0);
    let p = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
    assert!(p.linked && p.sends == 1);
    assert_eq!(
        post(&f.start().await, &example!("approval-reply"), 202).await["duplicate"],
        false
    );
}

struct Case {
    delivered: bool,
    attempt: u32,
}
impl always_on_agent::dispatcher::ReviewSource for Case {
    async fn verified(&self, m: &Message) -> Option<always_on_agent::dispatcher::VerifiedReview> {
        use always_on_agent::dispatcher::{Verdict, VerifiedReview};
        let verdict = if self.delivered {
            Verdict::Delivered(Receipt {
                remote_id: "remote-found".into(),
                anchor: Some(Anchor {
                    channel: "colink".into(),
                    scope: m.ordering_key(),
                    anchor_id: "remote-found".into(),
                }),
            })
        } else {
            Verdict::ConfirmedAbsent
        };
        Some(VerifiedReview {
            message_id: m.message_id.clone(),
            fingerprint: m.fingerprint(),
            attempt: self.attempt,
            operator_id: "mock-operator".into(),
            evidence_ref: "case-73".into(),
            verdict,
        })
    }
}

#[tokio::test]
async fn manual_review_is_scope_bound_audited_and_never_posts_directly() {
    for delivered in [true, false] {
        let f = Fixture::new();
        let m = message(example!("outbox-reminder"));
        f.queue.seed_output(&m).await.unwrap();
        let mut d = f.dispatcher(Stalled::default());
        d.config.channel_timeout = Duration::from_millis(500);
        assert_eq!(d.step().await.unwrap(), Step::Held);
        assert_eq!(
            d.review_held(
                &m.message_id,
                &Case {
                    delivered,
                    attempt: 2
                }
            )
            .await
            .unwrap(),
            Step::Held
        );
        let result = d
            .review_held(
                &m.message_id,
                &Case {
                    delivered,
                    attempt: 1,
                },
            )
            .await
            .unwrap();
        assert_eq!(
            result,
            if delivered {
                Step::Delivered
            } else {
                Step::Retry
            }
        );
        let p = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
        assert_eq!(p.reviews.len(), 1);
        assert_eq!(p.reviews[0].evidence_ref, "case-73");
        assert_ne!(p.reviews[0].operator_key, "mock-operator");
        assert_eq!(p.sends, 1);
        assert_eq!(d.channel.0.load(Ordering::Relaxed), 1);
        assert_eq!(d.step().await.unwrap(), Step::Idle);
    }
}

#[tokio::test]
async fn concurrent_exact_anchors_are_isolated_and_thread_ambiguity_is_sticky() {
    let f = Fixture::new();
    let base = Bindings(f.bucket());
    let other = Bindings(f.bucket());
    let a = Anchor {
        scope: "scope".into(),
        channel: "colink".into(),
        anchor_id: "shared-id".into(),
    };
    let b = Binding {
        target: ReplyTarget {
            agent_id: "agent-a".into(),
            session_id: "first".into(),
            call_id: None,
        },
        policy: None,
    };
    let mut c = b.clone();
    c.target.session_id = "second".into();
    let (left, right) = tokio::join!(
        base.bind(a.clone(), b.clone()),
        other.bind(a.clone(), c.clone())
    );
    assert_ne!(left.is_ok(), right.is_ok());
    let first = base.resolve(&a, false, false).await.unwrap();
    assert!(first == if left.is_ok() { b.clone() } else { c.clone() });
    let foreign = Anchor {
        scope: "other-tenant".into(),
        ..a.clone()
    };
    assert!(matches!(
        base.resolve(&foreign, false, true).await,
        Err(ResolveError::Missing)
    ));
    for (id, target) in [("b", b.clone()), ("c", c), ("d", b)] {
        base.bind(
            Anchor {
                anchor_id: id.into(),
                ..a.clone()
            },
            target,
        )
        .await
        .unwrap();
    }
    let miss = Anchor {
        anchor_id: "none".into(),
        ..a
    };
    assert!(matches!(
        other.resolve(&miss, false, true).await,
        Err(ResolveError::Conflict)
    ));
}

#[tokio::test]
async fn dispatcher_can_progress_on_a_second_target_during_a_slow_post() {
    struct Slow(MockColink, tokio::sync::Notify);
    impl Connector for Slow {
        type Error = Failure;
        async fn deliver(&self, m: &Message) -> Result<Receipt, Failure> {
            if m.message_id == "first" {
                self.1.notified().await
            }
            self.0.deliver(m).await
        }
    }
    impl Channel for Slow {}
    let f = Fixture::new();
    for (id, chat) in [
        ("first", "chat-8"),
        ("blocked", "chat-8"),
        ("other", "chat-9"),
    ] {
        let mut m = message(example!("outbox-reminder"));
        m.message_id = id.into();
        m.delivery_metadata.conversation_id = chat.into();
        f.queue.seed_output(&m).await.unwrap();
    }
    let mut d = f.dispatcher(Slow(MockColink(f.bucket()), tokio::sync::Notify::new()));
    d.config.concurrency = 2;
    d.config.renew_every = Duration::from_millis(100);
    d.config.poll_min = Duration::from_millis(10);
    let d = Arc::new(d);
    let (stop, stopped) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(d.clone().run(async { stopped.await.unwrap() }));
    use always_on_agent::mock::Status;
    tokio::time::timeout(Duration::from_secs(6), async {
        loop {
            let rows = f.queue.rows().await.unwrap();
            if rows[2].status == Status::Done && matches!(rows[0].status, Status::Sending { .. }) {
                assert_eq!(rows[1].status, Status::Pending);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await
        }
        d.channel.1.notify_one();
        while !f
            .queue
            .rows()
            .await
            .unwrap()
            .iter()
            .all(|r| r.status == Status::Done)
        {
            tokio::time::sleep(Duration::from_millis(20)).await
        }
    })
    .await
    .unwrap();
    stop.send(()).unwrap();
    task.await.unwrap();
}

#[tokio::test]
async fn timer_registration_round_trip_and_retry_preserve_business_origin() {
    let f = Fixture::new();
    let url = f.start().await;
    for (reg, kind, source) in [
        (example!("timer-registration"), "followup_fire", "followup"),
        (example!("schedule-registration"), "schedule_fire", "timer"),
    ] {
        // 模拟 Timer 只保存注册契约，重启后从磁盘读取，按计划时间构造到期事件。
        let path = f.dir.path().join("registration.json");
        std::fs::write(&path, serde_json::to_vec(&reg).unwrap()).unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        let mut target = saved["delivery_metadata"].clone();
        target["channel_id"] = saved["channel_id"].clone();
        let id = saved["timer_id"].as_str().unwrap();
        let at = saved["next_fire_at"].as_str().unwrap();
        let v = json!({"agent_id":saved["agent_id"],"event_type":kind,"source_type":source,
            "event_id":if source=="followup"{id.to_owned()}else{format!("{id}@{at}")},
            "created_at":at,"source_metadata":target,"payload":{"timer_id":id,"scheduled_at":at,"callback_event":saved["callback_event"]}});
        assert_eq!(post(&url, &v, 202).await["duplicate"], false);
        worker_step(&f.queue).await.unwrap();
        assert_eq!(post(&f.start().await, &v, 202).await["duplicate"], true);
        assert!(!worker_step(&f.queue).await.unwrap());
    }
    let rows = f.queue.rows().await.unwrap();
    assert_eq!(rows.len(), 2);
    assert_ne!(rows[0].message.session_id, rows[1].message.session_id);
    assert_eq!(
        rows[0].message.ordering_key(),
        rows[1].message.ordering_key()
    );
    let d = f.dispatcher(MockColink(f.bucket()));
    for _ in 0..2 {
        assert_eq!(d.step().await.unwrap(), Step::Delivered)
    }
}

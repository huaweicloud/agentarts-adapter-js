use super::*;
use always_on_agent::{
    async_delivery::outbox::{Delivery, Dependency, OutboxConsumer},
    dispatcher::{
        Attempt, Channel, Connector, DispatchError, Evidence, Failure, Ledger, LedgerError,
        Progress, Receipt, RouteCheck, RouteError, StoreToken, Transition,
    },
};
use std::sync::atomic::{AtomicUsize, Ordering};

#[tokio::test]
async fn missing_dependency_is_fifo_and_explicit_independence_can_bypass_only_normal_backoff() {
    let f = Fixture::new();
    let q = &f.queue;
    let first = message(example!("outbox-message"));
    let mut omitted = example!("outbox-reminder");
    omitted
        .as_object_mut()
        .unwrap()
        .remove("depends_on_message_id");
    omitted["message_id"] = json!("missing-dependency");
    let omitted = message(omitted);
    let independent = message(example!("outbox-reminder"));
    assert_eq!(omitted.dependency, Dependency::Unspecified);
    assert!(!omitted.urgent());
    assert_eq!(independent.dependency, Dependency::Independent);
    assert!(independent.urgent());
    q.seed_output(&first).await.unwrap();
    q.seed_output(&omitted).await.unwrap();
    let d = q.claim_next("agent-a").await.unwrap().unwrap();
    q.retry(&d, SystemTime::now() + Duration::from_secs(60), "backoff")
        .await
        .unwrap();
    assert!(q.claim_next("agent-a").await.unwrap().is_none());
    let mut ordinary = first.clone();
    ordinary.message_id = "dependent-ordinary".into();
    ordinary.dependency = Dependency::After(first.message_id);
    q.seed_output(&ordinary).await.unwrap();
    q.seed_output(&independent).await.unwrap();
    assert_eq!(
        q.claim_next("agent-a").await.unwrap().unwrap().message,
        independent
    );
}

#[tokio::test]
async fn lease_generation_never_goes_back_and_stale_tokens_cannot_overwrite_a_receipt() {
    let f = Fixture::new();
    let q = &f.queue;
    let d = f.dispatcher(MockColink(f.bucket()));
    let m = message(example!("outbox-message"));
    q.seed_output(&m).await.unwrap();
    let first = q.claim_next("agent-a").await.unwrap().unwrap();
    let renewed = q.renew(&first).await.unwrap();
    assert_eq!(renewed.generation, first.lease.generation);
    assert_eq!(renewed.id, first.lease.id);
    assert!(renewed.expires_at >= first.lease.expires_at);
    let mut old = d.ledger.begin(&first).await.unwrap();
    d.ledger
        .advance(&mut old, Transition::StartSending)
        .await
        .unwrap();
    q.retry(&first, SystemTime::now(), "test_handoff")
        .await
        .unwrap();
    let second = q.claim_next("agent-a").await.unwrap().unwrap();
    assert!(second.lease.generation > first.lease.generation);
    let mut current = d.ledger.begin(&second).await.unwrap();
    assert!(matches!(
        d.ledger.begin(&first).await,
        Err(LedgerError::Stale)
    ));
    assert!(matches!(
        d.ledger.advance(&mut old, Transition::Unknown).await,
        Err(LedgerError::Stale)
    ));
    assert!(q.renew(&first).await.is_err());
    let r = d.channel.deliver(&m).await.unwrap();
    d.ledger
        .advance(&mut current, Transition::Receipt(r.clone()))
        .await
        .unwrap();
    for t in [
        Transition::Unknown,
        Transition::StartSending,
        Transition::Dead("late".into()),
        Transition::Retry {
            at: SystemTime::now(),
            reason: "late".into(),
        },
    ] {
        assert!(matches!(
            d.ledger.advance(&mut current, t).await,
            Err(LedgerError::Invalid)
        ));
    }
    assert_eq!(
        d.ledger
            .inspect(&m.message_id)
            .await
            .unwrap()
            .unwrap()
            .evidence,
        Evidence::Sent(r)
    );
}

#[derive(Default)]
struct Count(AtomicUsize);
impl Connector for Count {
    type Error = Failure;
    async fn deliver(&self, _: &Message) -> Result<Receipt, Failure> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Err(Failure::Unknown)
    }
}
impl Channel for Count {}

// 以服务外部实现者的身份装配独立 Token，在发送意图落盘后强制切换持有者。
struct Handoff {
    inner: LedgerStore<FileBucket>,
    queue: Queues,
}
impl Ledger for Handoff {
    type Token = (Attempt<StoreToken>, Delivery);
    async fn begin(&self, d: &Delivery) -> Result<Attempt<Self::Token>, LedgerError> {
        let a = self.inner.begin(d).await?;
        Ok(Attempt {
            progress: a.progress.clone(),
            token: (a, d.clone()),
        })
    }
    async fn advance(
        &self,
        a: &mut Attempt<Self::Token>,
        t: Transition,
    ) -> Result<(), LedgerError> {
        let handoff = matches!(t, Transition::StartSending);
        self.inner.advance(&mut a.token.0, t).await?;
        a.progress = a.token.0.progress.clone();
        if handoff {
            self.queue
                .retry(&a.token.1, SystemTime::now(), "test_handoff")
                .await
                .unwrap();
            let next = self.queue.claim_next("agent-a").await.unwrap().unwrap();
            assert!(next.lease.generation > a.token.1.lease.generation);
            self.inner.begin(&next).await?;
        }
        Ok(())
    }
    async fn inspect(&self, id: &str) -> Result<Option<Progress>, LedgerError> {
        self.inner.inspect(id).await
    }
}

#[tokio::test]
async fn handoff_during_sending_intent_stops_old_instance_before_external_request() {
    let f = Fixture::new();
    let m = message(example!("outbox-message"));
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(Count::default());
    let d = Dispatcher {
        ledger: Handoff {
            inner: d.ledger,
            queue: f.queue.clone(),
        },
        config: d.config,
        channel: d.channel,
        routes: d.routes,
        outbox: d.outbox,
        correlation: d.correlation,
    };
    assert!(matches!(d.step().await, Err(DispatchError::Queue)));
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 0);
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

struct Unavailable;
impl RouteCheck for Unavailable {
    async fn check(&self, _: &Message) -> Result<(), RouteError> {
        Err(RouteError::Unavailable(
            "permission_timeout",
            Duration::from_secs(90),
        ))
    }
}

#[tokio::test]
async fn permission_outage_is_deferred_without_sending_or_using_delivery_budget() {
    let f = Fixture::new();
    let m = message(example!("outbox-message"));
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(Count::default());
    let d = Dispatcher {
        routes: Unavailable,
        config: d.config,
        channel: d.channel,
        ledger: d.ledger,
        outbox: d.outbox,
        correlation: d.correlation,
    };
    let before = SystemTime::now();
    assert_eq!(d.step().await.unwrap(), Step::Retry);
    let p = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
    assert_eq!((p.sends, p.deferrals), (0, 1));
    assert!(matches!(p.evidence,Evidence::Deferred{at,..} if at>=before+Duration::from_secs(90)));
    let rows = f.queue.rows().await.unwrap();
    assert_eq!(rows[0].attempts, 0);
    assert_eq!(rows[0].last_error.as_deref(), Some("permission_timeout"));
    assert_eq!(d.step().await.unwrap(), Step::Idle);
    assert_eq!(d.channel.0.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn repeated_permission_deferrals_preserve_all_four_attempts_across_reclaims() {
    let f = Fixture::new();
    let q = &f.queue;
    let m = message(example!("outbox-message"));
    q.seed_output(&m).await.unwrap();
    // 人工把测试记录的下次可领时刻设为当前时刻。真实间隔由 backoff 的单测验证。
    for n in 0u32..8 {
        let d = f.dispatcher(Count::default());
        let lease = q.claim_next("agent-a").await.unwrap().unwrap();
        let mut a = d.ledger.begin(&lease).await.unwrap();
        assert_eq!(
            (a.progress.deferrals, a.progress.sends),
            (n.min(4), n.saturating_sub(4))
        );
        let at = SystemTime::now();
        let reason = "test".to_owned();
        let transition = if n < 4 {
            Transition::Defer { at, reason }
        } else {
            d.ledger
                .advance(&mut a, Transition::StartSending)
                .await
                .unwrap();
            if n == 7 {
                assert!(matches!(
                    d.ledger
                        .advance(
                            &mut a,
                            Transition::Retry {
                                at,
                                reason: reason.clone()
                            }
                        )
                        .await,
                    Err(LedgerError::Invalid)
                ));
                d.ledger
                    .advance(&mut a, Transition::Dead(reason.into()))
                    .await
                    .unwrap();
                q.mark_dead(&lease, &"exhausted".into()).await.unwrap();
                break;
            }
            Transition::Retry { at, reason }
        };
        d.ledger.advance(&mut a, transition).await.unwrap();
        q.retry(&lease, at, "test").await.unwrap();
    }
    let p = f
        .dispatcher(Count::default())
        .ledger
        .inspect(&m.message_id)
        .await
        .unwrap()
        .unwrap();
    assert_eq!((p.deferrals, p.sends), (4, 4));
    assert!(matches!(p.evidence, Evidence::Dead(_)));
    assert!(q.claim_next("agent-a").await.unwrap().is_none());
}

impl always_on_agent::delivery::InstanceBound for Handoff {
    fn instance(&self) -> &always_on_agent::delivery::Instance {
        self.inner.instance()
    }
}

struct SlowChannel(Step);
impl Connector for SlowChannel {
    type Error = Failure;
    async fn deliver(&self, m: &Message) -> Result<Receipt, Failure> {
        // 超过首次授权的期限，至少有一次后台续租后才能完成。
        tokio::time::sleep(Duration::from_millis(1400)).await;
        match self.0 {
            Step::Retry => Err(Failure::Retry("unavailable", Duration::ZERO)),
            Step::Dead => Err(Failure::Permanent("denied")),
            Step::Delivered => Ok(Receipt {
                remote_id: "slow".into(),
                anchor: Some(always_on_agent::correlation::Anchor {
                    anchor_id: "slow".into(),
                    scope: m.ordering_key(),
                    channel: m.delivery_metadata.provider.clone(),
                }),
            }),
            _ => unreachable!(),
        }
    }
}
impl Channel for SlowChannel {}

#[tokio::test]
async fn heartbeat_renewals_reach_link_retry_and_dead_after_initial_lease_expires() {
    use always_on_agent::mock::Status;
    async fn check(outcome: Step) {
        let f = Fixture::new();
        let m = message(example!("outbox-message"));
        f.queue.seed_output(&m).await.unwrap();
        let mut d = f.dispatcher(SlowChannel(outcome));
        d.outbox.lease = Duration::from_secs(1);
        d.config.renew_every = Duration::from_millis(120);
        assert_eq!(d.step().await.unwrap(), d.channel.0);
        let row = f.queue.rows().await.unwrap().remove(0);
        assert_eq!(row.generation, 1);
        let state = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
        assert_eq!(state.sends, 1);
        match (d.channel.0, row.status, state.evidence) {
            (Step::Delivered, Status::Done, Evidence::Sent(_)) => assert!(state.linked),
            (Step::Retry, Status::Waiting(when), Evidence::Retry { at, .. }) => {
                assert_eq!(when, at)
            }
            (Step::Dead, Status::Dead(code), Evidence::Dead(reason)) => {
                assert_eq!(code, reason.code())
            }
            other => panic!("inconsistent settlement: {other:?}"),
        }
    }
    tokio::join!(
        check(Step::Delivered),
        check(Step::Retry),
        check(Step::Dead)
    );
}

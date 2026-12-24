use super::*;
use always_on_agent::dispatcher::{Channel, Connector, Evidence, Failure, Ledger, colink::Colink};
use axum::{
    Json, Router,
    http::StatusCode,
    routing::{get, post as route_post},
};

async fn client(app: Router, query: bool) -> Colink {
    Colink::new(
        serve(app).await.parse().unwrap(),
        query,
        Duration::from_secs(3),
    )
    .unwrap()
}

#[tokio::test]
async fn receipt_links_exact_reply_and_gateway_conflicts_are_not_overridden() {
    let f = Fixture::new();
    let api = client(
        Router::new().route(
            "/messages",
            route_post(|Json(body): Json<Value>| async move {
                assert_eq!(body["conversation_id"], "chat-8");
                assert_eq!(body["artifact_ref"], "report-demo-01");
                assert!(body.get("session_id").is_none());
                Json(example!("receipt"))
            }),
        ),
        false,
    )
    .await;
    let d = f.dispatcher(api);
    f.queue
        .seed_output(&message(example!("outbox-message")))
        .await
        .unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Delivered);
    let url = f.start().await;
    let mut reply = example!("thread-reply");
    post(&url, &reply, 202).await;
    reply["session_id"] = json!("wrong");
    assert_eq!(post(&url, &reply, 409).await, example!("conflict"));
    let other = f.dispatcher(MockColink(f.bucket()));
    f.queue
        .seed_output(&message(example!("outbox-reminder")))
        .await
        .unwrap();
    assert_eq!(other.step().await.unwrap(), Step::Delivered);
    reply["session_id"] = json!("session-chat-01");
    reply["payload"]["reply_to_message_id"] = json!("ambiguous");
    post(&url, &reply, 409).await;
    assert_eq!(
        post(&url, &example!("thread-reply"), 202).await["duplicate"],
        true
    );
}

#[tokio::test]
async fn card_connector_keeps_policy_local() {
    let c = client(
        Router::new().route(
            "/cards",
            route_post(|Json(body): Json<Value>| async move {
                assert_eq!(body["callback_anchor_id"], "card-72");
                assert!(
                    body.get("authorized_approvers").is_none() && body.get("call_id").is_none()
                );
                Json(example!("card-receipt"))
            }),
        ),
        false,
    )
    .await;
    assert_eq!(
        c.deliver(&card()).await.unwrap().anchor.unwrap().anchor_id,
        "card-72"
    );
}

#[tokio::test]
async fn rate_limit_uses_later_deadline_and_persists_it() {
    let f = Fixture::new();
    let c = client(
        Router::new().route(
            "/messages",
            route_post(|| async { (StatusCode::TOO_MANY_REQUESTS, [("retry-after", "120")]) }),
        ),
        false,
    )
    .await;
    let d = f.dispatcher(c);
    let m = message(example!("outbox-message"));
    f.queue.seed_output(&m).await.unwrap();
    let before = SystemTime::now();
    assert_eq!(d.step().await.unwrap(), Step::Retry);
    let Some(Evidence::Retry { at, .. }) = d
        .ledger
        .inspect(&m.message_id)
        .await
        .unwrap()
        .map(|p| p.evidence)
    else {
        panic!()
    };
    assert!(at >= before + Duration::from_secs(120));
    assert_eq!(d.step().await.unwrap(), Step::Idle);
}

#[tokio::test]
async fn query_after_ambiguous_error_requires_matching_evidence() {
    let m = message(example!("outbox-message"));
    let routes = Router::new()
        .route(
            "/messages",
            route_post(|| async { StatusCode::BAD_GATEWAY }),
        )
        .route("/deliveries", get(|| async { Json(example!("receipt")) }));
    let disabled = client(routes.clone(), false).await;
    assert!(matches!(
        disabled.reconcile(&m).await,
        Err(Failure::Unknown)
    ));
    let f = Fixture::new();
    let d = f.dispatcher(client(routes, true).await);
    f.queue.seed_output(&m).await.unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Delivered);
    let wrong = client(
        Router::new().route(
            "/deliveries",
            get(|| async { Json(example!("card-receipt")) }),
        ),
        true,
    )
    .await;
    assert!(matches!(wrong.reconcile(&m).await, Err(Failure::Unknown)));
    let absent = client(
        Router::new().route(
            "/deliveries",
            get(|| async { Json(json!({"message_id":"out-report-1","status":"not_delivered"})) }),
        ),
        true,
    )
    .await;
    assert!(matches!(absent.reconcile(&m).await, Err(Failure::Unknown)));
}

#[tokio::test]
async fn contradictory_receipt_fields_do_not_create_a_false_anchor() {
    for (field, bad) in [
        ("channel", "other"),
        ("kind", "card"),
        ("scope", "other"),
        ("anchor_id", "wrong"),
    ] {
        let mut v = example!("receipt");
        v["anchor"][field] = json!(bad);
        let api = client(
            Router::new().route("/messages", route_post(move || async move { Json(v) })),
            false,
        )
        .await;
        let f = Fixture::new();
        let m = message(example!("outbox-message"));
        f.queue.seed_output(&m).await.unwrap();
        let d = f.dispatcher(api);
        assert_eq!(d.step().await.unwrap(), Step::Held);
        let p = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
        assert!(
            matches!(p.evidence,Evidence::Sent(r) if r.remote_id=="remote-81" && r.anchor.is_none())
        );
        assert!(!p.linked);
        assert_eq!(
            post(&f.start().await, &example!("thread-reply"), 503).await["code"],
            "anchor_pending"
        );
    }
}

#[tokio::test]
async fn confirmed_card_can_only_repair_the_original_remote_id_without_a_second_post() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let sends = Arc::new(AtomicUsize::new(0));
    let counter = sends.clone();
    let routes=Router::new().route("/cards",route_post(move ||{
        counter.fetch_add(1,Ordering::Relaxed);
        async{Json(json!({"message_id":"out-approval-1","remote_id":"remote-82","status":"delivered"}))}
    }));
    let f = Fixture::new();
    let m = card();
    f.queue.seed_output(&m).await.unwrap();
    let d = f.dispatcher(client(routes.clone(), true).await);
    assert_eq!(d.step().await.unwrap(), Step::Held);
    let mut wrong = example!("card-receipt");
    wrong["remote_id"] = json!("different");
    let absent = json!({"message_id":"out-approval-1","status":"not_delivered"});
    for (response, expected) in [
        (absent, Step::Held),
        (wrong, Step::Held),
        (example!("card-receipt"), Step::Delivered),
    ] {
        let app = routes
            .clone()
            .route("/deliveries", get(move || async move { Json(response) }));
        let restarted = f.dispatcher(client(app, true).await);
        assert_eq!(restarted.step().await.unwrap(), Step::Idle);
        let result = restarted.reconcile_held(&m.message_id).await.unwrap();
        assert_eq!(result, expected);
        let p = restarted
            .ledger
            .inspect(&m.message_id)
            .await
            .unwrap()
            .unwrap();
        let Evidence::Sent(r) = p.evidence else {
            panic!("lost receipt")
        };
        assert_eq!(r.remote_id, "remote-82");
        assert_eq!(p.sends, 1);
        assert_eq!(p.linked, expected == Step::Delivered);
        assert_eq!(r.anchor.is_some(), p.linked);
    }
    assert_eq!(sends.load(Ordering::Relaxed), 1);
    post(&f.start().await, &example!("approval-reply"), 202).await;
}

#[tokio::test]
async fn only_scoped_final_negative_proof_unlocks_retries() {
    let m = message(example!("outbox-message"));
    let negative = json!({"message_id":m.message_id,"scope":m.ordering_key(),"status":"not_delivered","final":true});
    for bad in ["scope", "final", "error", "thread_id", "remote_id", "valid"] {
        let mut result = negative.clone();
        if bad != "valid" {
            result[bad] = json!("wrong")
        }
        let expected_scope = m.ordering_key();
        let api = client(
            Router::new()
                .route(
                    "/messages",
                    route_post(|| async { StatusCode::BAD_GATEWAY }),
                )
                .route(
                    "/deliveries",
                    get(
                        move |axum::extract::Query(q): axum::extract::Query<
                            std::collections::HashMap<String, String>,
                        >| async move {
                            assert_eq!(q["scope"], expected_scope);
                            Json(result)
                        },
                    ),
                ),
            true,
        )
        .await;
        let f = Fixture::new();
        f.queue.seed_output(&m).await.unwrap();
        let d = f.dispatcher(api);
        let outcome = d.step().await.unwrap();
        assert_eq!(
            outcome,
            if bad == "valid" {
                Step::Retry
            } else {
                Step::Held
            }
        );
        assert_eq!(
            d.ledger
                .inspect(&m.message_id)
                .await
                .unwrap()
                .unwrap()
                .sends,
            1
        );
        assert_eq!(d.step().await.unwrap(), Step::Idle);
    }
}

#[tokio::test]
async fn nonfinal_duplicate_and_oversized_http_responses_never_complete_delivery() {
    let m = message(example!("outbox-message"));
    for (code, body) in [
        (StatusCode::ACCEPTED, example!("receipt").to_string()),
        (
            StatusCode::OK,
            r#"{"message_id":"out-report-1","remote_id":"x","remote_id":"remote-81"}"#.into(),
        ),
        (StatusCode::OK, "z".repeat(65537)),
        (
            StatusCode::OK,
            json!({"message_id":m.message_id,"remote_id":"remote-81","final":false}).to_string(),
        ),
    ] {
        let c = client(
            Router::new().route("/messages", route_post(move || async move { (code, body) })),
            false,
        )
        .await;
        assert!(matches!(c.deliver(&m).await, Err(Failure::Unknown)));
    }
}

#[tokio::test]
async fn credentials_redirects_and_untrusted_endpoints_are_rejected() {
    for url in [
        "http://outside.invalid/",
        "https://me:secret@outside.invalid/",
        "https://outside.invalid/?token=x",
        "https://outside.invalid/#x",
        "https://outside.invalid/base",
    ] {
        assert!(Colink::new(url.parse().unwrap(), true, Duration::from_secs(1)).is_err());
    }
    let c = client(
        Router::new()
            .route(
                "/messages",
                route_post(|| async { axum::response::Redirect::temporary("/redirect") }),
            )
            .route(
                "/redirect",
                route_post(|| async { Json(example!("receipt")) }),
            ),
        true,
    )
    .await;
    assert!(matches!(
        c.deliver(&message(example!("outbox-message"))).await,
        Err(Failure::Unknown)
    ));
}

#[tokio::test]
async fn revoked_or_wrong_audience_artifacts_and_withdrawn_cards_never_send() {
    use always_on_agent::async_delivery::outbox::RecoveryQueue;
    let f = Fixture::new();
    let mut d = f.dispatcher(MockColink(f.bucket()));
    let mut report = message(example!("outbox-message"));
    report.delivery_metadata.conversation_id = "different".into();
    f.queue.seed_output(&report).await.unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    let mut expired = message(example!("outbox-message"));
    expired.message_id = "expired".into();
    d.routes.artifact_until = chrono::Utc::now() - chrono::Duration::seconds(1);
    f.queue.seed_output(&expired).await.unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    let card = card();
    f.queue.seed_output(&card).await.unwrap();
    f.queue
        .revise_approval(&card.session_id, "call-6", None)
        .await
        .unwrap();
    assert_eq!(d.step().await.unwrap(), Step::Dead);
    let attention = f.queue.attention("agent-a", 0, 10).await.unwrap();
    assert_eq!(attention.len(), 3);
    assert!(
        attention
            .iter()
            .all(|r| r.attempts == 0 && r.state == "dead")
    );
    assert_eq!(attention[2].reason, "approval_not_pending");
}

#[tokio::test]
async fn excessive_rate_limit_is_visible_without_retrying_before_the_platform_deadline() {
    use always_on_agent::async_delivery::outbox::RecoveryQueue;
    for wait in [
        "315360000",
        "18446744073709551615",
        "18446744073709551616",
        "Thu, 31 Dec 2099 23:59:59 GMT",
    ] {
        let f = Fixture::new();
        let c = client(
            Router::new().route(
                "/messages",
                route_post(move || async move {
                    (StatusCode::TOO_MANY_REQUESTS, [("retry-after", wait)])
                }),
            ),
            false,
        )
        .await;
        let d = f.dispatcher(c);
        let m = message(example!("outbox-message"));
        f.queue.seed_output(&m).await.unwrap();
        assert_eq!(d.step().await.unwrap(), Step::Dead, "{wait}");
        assert_eq!(d.step().await.unwrap(), Step::Idle);
        let rows = f.queue.attention("agent-a", 0, 10).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].reason, "retry_after_exceeds_limit");
        let progress = d.ledger.inspect(&m.message_id).await.unwrap().unwrap();
        assert!(
            matches!(progress.evidence, Evidence::Dead(reason) if reason.code() == rows[0].reason)
        );
    }
}

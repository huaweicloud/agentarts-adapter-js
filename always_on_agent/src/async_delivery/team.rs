//! #59 / #60 / #61 的显式对接边界。投影只供契约验证，在真实能力通过前不提供入队或发送实现。
use super::{
    inbox::{Admission, EventKind},
    outbox::{Message, Target},
};
use crate::{
    delivery::{Instance, Route},
    inbox, outbox,
};
use serde_json::Value;

/// 由代码评审和联调证据维护，环境变量不能自行声明能力已满足。
pub const PENDING: &[&str] = &[
    "inbox.atomic_admission_and_approval",
    "lakebase.atomic_settlement",
    "worker.timer_session_and_approval_resume",
    "outbox.stable_identity_and_original_route",
    "outbox.target_order_and_priority",
    "outbox.lease_fencing_and_receipt_recovery",
    "outbox.timer_feedback",
];

pub fn check_configuration() -> Result<(), String> {
    let backend = match std::env::var("AOA_BACKEND") {
        Ok(v) => v,
        Err(std::env::VarError::NotPresent) => "mock".into(),
        Err(_) => return Err("invalid AOA_BACKEND".into()),
    };
    check_backend(&backend)
}

pub fn check_backend(name: &str) -> Result<(), String> {
    match name {
        "mock" => Ok(()),
        "lakebase" => Err(format!(
            "LakeBase integration blocked pending verification of {}",
            PENDING.join(", ")
        )),
        _ => Err("unsupported AOA_BACKEND".into()),
    }
}

/// 保留提交时校验所需的完整 Admission。#59 单独的 Event 无法表达版本及原子受理语义。
pub fn inbox_projection(instance: &Instance, a: &Admission) -> Result<inbox::Event, &'static str> {
    let e = &a.event;
    let route: Route = serde_json::from_slice(&e.source_metadata).map_err(|_| "invalid_route")?;
    if instance != &a.source.instance
        || instance.agent_id != e.agent_id
        || route.tenant_id != instance.tenant_id
        || !route.valid()
    {
        return Err("instance_mismatch");
    }
    let mut payload = e.payload.clone();
    let kind = match &e.kind {
        EventKind::UserMessage { session_id } => inbox::EventKind::UserMessage {
            session_id: session_id.clone(),
        },
        EventKind::Mention { session_id } => inbox::EventKind::Mention {
            session_id: session_id.clone(),
        },
        EventKind::FollowUpFire => inbox::EventKind::FollowUpFire,
        EventKind::ScheduleFire => inbox::EventKind::ScheduleFire,
        EventKind::Trigger => return Err("unsupported_trigger"),
        EventKind::ApprovalReply {
            session_id,
            call_id,
        } => {
            let approval = a.approval.as_ref().ok_or("missing_authorization")?;
            let mut body: Value = crate::json::decode(&payload).map_err(|_| "invalid_payload")?;
            if body["call_id"] != *call_id
                || body["actor_id"] != approval.actor_id
                || body["callback_anchor_id"] != approval.callback_anchor_id
                || body["decision"] != serde_json::json!(approval.decision)
                || approval.target_scope != route.ordering_key(&e.agent_id)
            {
                return Err("approval_conflict");
            }
            body["operator_id"] = Value::String(approval.actor_id.clone());
            payload = serde_json::to_vec(&body).map_err(|_| "invalid_payload")?;
            inbox::EventKind::ApprovalReply {
                session_id: session_id.clone(),
                call_id: call_id.clone(),
            }
        }
    };
    if !inbox::content::source_type_allowed(&kind, &e.source_type) {
        return Err("invalid_source");
    }
    Ok(inbox::Event {
        kind,
        payload,
        agent_id: e.agent_id.clone(),
        event_id: e.event_id.clone(),
        source_type: e.source_type.clone(),
        source_metadata: e.source_metadata.clone(),
        created_at: e.created_at,
    })
}

/// 使用 #59 独立的投递元数据字段。优先级、依赖和租约版本还须由队列扩展提供。
pub fn outbox_projection(
    instance: &Instance,
    m: &Message,
) -> Result<outbox::OutboundMessage, &'static str> {
    if m.agent_id != instance.agent_id
        || m.delivery_metadata.tenant_id != instance.tenant_id
        || !m.delivery_metadata.valid()
    {
        return Err("instance_mismatch");
    }
    let target = match &m.target {
        Target::ImMessage { thread_id } => outbox::Target::ImMessage {
            thread_id: thread_id.clone(),
        },
        Target::ImCard { recipient, call_id } => outbox::Target::ImCard {
            recipient: recipient.clone(),
            call_id: call_id.clone(),
        },
        _ => return Err("unsupported_target"),
    };
    Ok(outbox::OutboundMessage {
        message: outbox::Message {
            agent_id: m.agent_id.clone(),
            session_id: m.session_id.clone(),
            message_id: m.message_id.clone(),
            target,
            payload: m.payload.clone(),
        },
        kind: serde_json::json!(m.kind)
            .as_str()
            .ok_or("invalid_kind")?
            .into(),
        delivery_metadata: serde_json::to_vec(&m.delivery_metadata).map_err(|_| "invalid_route")?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        api_handler::{ApiHandler, Caller, Handler, HandlerDependencies, Request, WorkerSignal},
        async_delivery::{
            inbox::{AdmissionError, EnqueueResult, InboxWriter, SourceRecord},
            outbox::ImRecord,
        },
        correlation::Bindings,
        delivery::InstanceBound,
        inbox::{InboxConsumer, PgInbox, ScopedInboxWriter},
        lakebase::{LakeBase, Transaction, fake::FakeDb},
        mock::FileBucket,
        outbox::{OutboxConsumer, OutboxSpecWriter, PgOutbox},
    };
    use std::sync::{Arc, Mutex};

    struct Capture(Instance, Arc<Mutex<Option<Admission>>>);
    impl InstanceBound for Capture {
        fn instance(&self) -> &Instance {
            &self.0
        }
    }
    impl InboxWriter for Capture {
        async fn lookup(&self, _: &SourceRecord) -> Result<bool, AdmissionError> {
            Ok(false)
        }
        async fn enqueue(&self, a: Admission) -> Result<EnqueueResult, AdmissionError> {
            *self.1.lock().unwrap() = Some(a);
            Ok(EnqueueResult::Accepted)
        }
    }
    fn instance() -> Instance {
        Instance {
            tenant_id: "tenant-demo".into(),
            agent_id: "agent-a".into(),
        }
    }
    #[tokio::test]
    async fn handler_timer_projection_roundtrips_through_pg_inbox_without_session() {
        for bytes in [
            include_str!("../../docs/examples/schedule-fire.json"),
            include_str!("../../docs/examples/followup-fire.json"),
        ] {
            let tmp = tempfile::tempdir().unwrap();
            let input = Arc::new(Mutex::new(None));
            let h = Handler {
                instance: instance(),
                deps: HandlerDependencies {
                    inbox: Capture(instance(), input.clone()),
                    correlation: Bindings(FileBucket::open(tmp.path()).unwrap()),
                    wake: WorkerSignal::default(),
                },
            };
            let req: Request = serde_json::from_str(bytes).unwrap();
            h.handle((
                Caller::Timer {
                    instance: instance(),
                    registration_domain: "default".into(),
                },
                req,
            ))
            .await
            .unwrap();
            let a = input.lock().unwrap().take().unwrap();
            let mut event = inbox_projection(&instance(), &a).unwrap();
            let db = FakeDb::new();
            let q = PgInbox::new(db, "tenant-demo", "test");
            event.created_at = std::time::UNIX_EPOCH;
            let expected_kind = event.kind.clone();
            q.enqueue_scoped(event, &a.source.key).await.unwrap();
            let claim = q.claim("agent-a").await.unwrap().unwrap();
            // ClaimedEvent.event_id 是平台实例 ID，内层事件保留 Handler 传入的来源 ID。
            let received = &claim.events[0].event;
            assert_eq!(received.event_id, a.event.event_id);
            assert_eq!(received.kind, expected_kind);
            assert!(received.kind.session_id().is_none());
            assert_eq!(received.payload, a.event.payload);
            assert!(check_backend("lakebase").is_err());
        }
    }
    #[tokio::test]
    async fn scoped_approval_uses_trusted_operator_and_call() {
        use crate::async_delivery::inbox::{Approval, Decision, Event};
        let v: Value =
            serde_json::from_str(include_str!("../../docs/examples/approval-event.json")).unwrap();
        let route: Route = serde_json::from_value(v["source_metadata"].clone()).unwrap();
        let mut a = Admission {
            source: SourceRecord {
                instance: instance(),
                key: "source".into(),
                principal: "identity".into(),
                session_id: None,
                fingerprint: "test".into(),
            },
            event: Event {
                kind: EventKind::ApprovalReply {
                    session_id: v["session_id"].as_str().unwrap().into(),
                    call_id: "call-6".into(),
                },
                event_id: "callback-93".into(),
                agent_id: "agent-a".into(),
                source_type: "callback".into(),
                source_metadata: serde_json::to_vec(&route).unwrap(),
                payload: serde_json::to_vec(&v["payload"]).unwrap(),
                created_at: std::time::UNIX_EPOCH,
                trace_id: "trace".into(),
            },
            approval: Some(Approval {
                actor_id: "user-9".into(),
                decision: Decision::Allow,
                policy_version: 1,
                callback_anchor_id: "card-72".into(),
                target_scope: route.ordering_key("agent-a"),
            }),
        };
        let event = inbox_projection(&instance(), &a).unwrap();
        let q = PgInbox::new(FakeDb::new(), "tenant-demo", "test");
        assert_eq!(
            q.enqueue_scoped(event, &a.source.key).await.unwrap(),
            inbox::EnqueueResult::Accepted
        );
        a.approval.as_mut().unwrap().actor_id = "other".into();
        assert!(inbox_projection(&instance(), &a).is_err());
    }

    #[tokio::test]
    async fn pg_outbox_accepts_independent_metadata_but_is_not_a_reliable_consumer() {
        let row: ImRecord =
            serde_json::from_str(include_str!("../../docs/examples/outbox-message.json")).unwrap();
        let m = Message::try_from(row).unwrap();
        let spec = outbox_projection(&instance(), &m).unwrap();
        assert_eq!(
            serde_json::from_slice::<Route>(&spec.delivery_metadata).unwrap(),
            m.delivery_metadata
        );
        let db = FakeDb::new();
        let q = PgOutbox::new(db.clone(), "tenant-demo", "dispatcher");
        let mut tx = db.begin().await.unwrap();
        q.enqueue_spec(&mut tx, spec).await.unwrap();
        tx.commit().await.unwrap();
        let actual = q.claim_next("agent-a").await.unwrap().unwrap();
        assert_eq!(actual.message.message_id, m.message_id);
        assert!(check_backend("lakebase").is_err());
    }
}

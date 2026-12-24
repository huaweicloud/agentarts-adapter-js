use super::{ApiHandler, HandlerDependencies, Wake};
use crate::async_delivery::inbox::{
    Admission, AdmissionError, Approval, Decision, EnqueueResult, Event, EventKind, InboxWriter,
    SourceRecord,
};
use crate::correlation::{Anchor, Binding, ReplyLookup, ResolveError};
use crate::delivery::{Instance, Route, key, valid_id};
use chrono::{DateTime, SecondsFormat, Utc};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use tokio::sync::Notify;

/// 只由认证适配器构造，不从事件体直接反序列化。
pub enum Caller {
    Gateway {
        instance: Instance,
        actor: String,
        channel: String,
        bot: String,
        /// 由可信来源提供的 ID 唯一域，不能从可变正文推断。
        id_domain: String,
        session: Option<String>,
    },
    Timer {
        instance: Instance,
        registration_domain: String,
    },
}

#[derive(Deserialize)]
pub struct Request {
    pub event_id: String,
    pub agent_id: String,
    pub event_type: String,
    pub source_type: String,
    pub source_metadata: Value,
    pub payload: Value,
    pub created_at: DateTime<Utc>,
    #[serde(default)]
    pub trace_id: String,
    #[serde(default, deserialize_with = "non_null_session")]
    pub session_id: Option<String>,
}

fn non_null_session<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Debug, thiserror::Error)]
pub enum IngressError {
    #[error("upload_timeout")]
    UploadTimeout,
    #[error("commit_unknown")]
    CommitUnknown,
    #[error("payload_too_large")]
    TooLarge,
    #[error("invalid_event")]
    Invalid,
    #[error("unexpected_session")]
    UnexpectedSession,
    #[error("unauthenticated")]
    Unauthenticated,
    #[error("forbidden")]
    Forbidden,
    #[error("session_conflict")]
    SessionConflict,
    #[error("anchor_conflict")]
    AnchorConflict,
    #[error("anchor_pending")]
    AnchorPending,
    #[error("overloaded")]
    Overloaded,
    #[error("storage_unavailable")]
    Unavailable,
    #[error(transparent)]
    Write(#[from] AdmissionError),
}

#[derive(Clone, Default)]
pub struct WorkerSignal(pub Arc<Notify>);
impl Wake for WorkerSignal {
    type Error = std::convert::Infallible;
    fn try_wake(&self, _: &str) -> Result<(), Self::Error> {
        self.0.notify_one();
        Ok(())
    }
}

pub struct Handler<I, C: ReplyLookup, W: Wake> {
    pub instance: Instance,
    pub deps: HandlerDependencies<I, C, W>,
}
fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str, IngressError> {
    v.get(k)
        .and_then(Value::as_str)
        .filter(|s| valid_id(s))
        .ok_or(IngressError::Invalid)
}

fn contains_override(v: &Value) -> bool {
    [
        "session_id",
        "call_id",
        "authorized_approvers",
        "policy_version",
        "delivery_metadata",
        "actor_id",
        "expires_at",
    ]
    .iter()
    .any(|name| v.get(name).is_some())
}

fn timer_event(req: &Request) -> Result<(EventKind, DateTime<Utc>), IngressError> {
    if req.session_id.is_some() {
        return Err(IngressError::UnexpectedSession);
    }
    let timer = field(&req.payload, "timer_id")?;
    let time = DateTime::parse_from_rfc3339(field(&req.payload, "scheduled_at")?)
        .map_err(|_| IngressError::Invalid)?
        .to_utc();
    if !req.payload["callback_event"].is_object() {
        return Err(IngressError::Invalid);
    }
    match (req.event_type.as_str(), req.source_type.as_str()) {
        ("followup_fire", "followup") if req.event_id == timer => {
            Ok((EventKind::FollowUpFire, time))
        }
        ("schedule_fire", "timer")
            if req.event_id
                == format!(
                    "{timer}@{}",
                    time.to_rfc3339_opts(SecondsFormat::AutoSi, true)
                ) =>
        {
            Ok((EventKind::ScheduleFire, time))
        }
        ("followup_fire" | "schedule_fire", _) => Err(IngressError::Invalid),
        _ => Err(IngressError::Forbidden),
    }
}

impl<I: InboxWriter, C: ReplyLookup, W: Wake> Handler<I, C, W> {
    async fn resolve(
        &self,
        req: &Request,
        route: &Route,
        id: &str,
        card: bool,
    ) -> Result<Binding, IngressError> {
        let a = Anchor {
            scope: route.ordering_key(&req.agent_id),
            channel: route.provider.clone(),
            anchor_id: id.to_owned(),
        };
        let binding = self
            .deps
            .correlation
            .resolve(&a, card, !card && route.thread_id.is_some())
            .await
            .map_err(|e| match e {
                ResolveError::Store(_) => IngressError::Unavailable,
                ResolveError::Pending => IngressError::AnchorPending,
                ResolveError::Missing | ResolveError::Conflict => IngressError::AnchorConflict,
            })?;
        if binding.target.agent_id != req.agent_id {
            return Err(IngressError::Forbidden);
        }
        if req
            .session_id
            .as_ref()
            .is_some_and(|s| s != &binding.target.session_id)
        {
            return Err(IngressError::SessionConflict);
        }
        Ok(binding)
    }

    async fn prepare(
        &self,
        caller: Caller,
        mut req: Request,
    ) -> Result<Option<Admission>, IngressError> {
        use IngressError::{Forbidden, Invalid};
        if !valid_id(&req.event_id)
            || !valid_id(&req.agent_id)
            || !req.payload.is_object()
            || req.session_id.as_deref().is_some_and(|v| !valid_id(v))
            || (!req.trace_id.is_empty() && !valid_id(&req.trace_id))
        {
            return Err(Invalid);
        }
        let route: Route =
            serde_json::from_value(req.source_metadata.clone()).map_err(|_| Invalid)?;
        if !route.valid() {
            return Err(Invalid);
        }
        if self.instance.tenant_id != route.tenant_id
            || self.instance.agent_id != req.agent_id
            || req
                .source_metadata
                .get("agent_id")
                .is_some_and(|v| v != &req.agent_id)
        {
            return Err(Forbidden);
        }
        // 只把约定好的来源字段交给 Worker，认证材料和外部路由覆盖项不得入库。
        if matches!(caller, Caller::Timer { .. }) && req.source_metadata.get("session_id").is_some()
        {
            return Err(IngressError::UnexpectedSession);
        }
        if (matches!(caller, Caller::Timer { .. }) || req.event_type == "approval_reply")
            && [
                &req.source_metadata,
                &req.payload,
                &req.payload["callback_event"],
            ]
            .into_iter()
            .any(contains_override)
        {
            return Err(Invalid);
        }
        req.source_metadata = serde_json::to_value(&route).map_err(|_| Invalid)?;
        let mut approval = None;
        let mut principal = key(("timer", &self.instance));
        let mut callback = None;
        let (kind, scope) = match caller {
            Caller::Timer {
                instance,
                registration_domain,
            } => {
                if !valid_id(&registration_domain) {
                    return Err(Forbidden);
                }
                if instance != self.instance {
                    return Err(Forbidden);
                }
                let (kind, scheduled) = timer_event(&req)?;
                let text = req.payload["callback_event"]["text"]
                    .as_str()
                    .filter(|v| !v.trim().is_empty())
                    .ok_or(Invalid)?;
                req.payload = serde_json::json!({
                    "timer_id": req.payload["timer_id"], "scheduled_at":scheduled,
                    "callback_event":{"text":text}
                });
                (
                    Some(kind),
                    key(("timer", registration_domain, &req.source_type)),
                )
            }
            Caller::Gateway {
                instance,
                actor,
                channel,
                bot,
                id_domain,
                session,
            } => {
                if instance != self.instance
                    || channel != route.channel_id
                    || bot != route.bot_id
                    || !valid_id(&id_domain)
                    || !valid_id(&actor)
                {
                    return Err(Forbidden);
                }
                principal = key(("gateway", &self.instance, &actor));
                let kind = match (req.event_type.as_str(), req.source_type.as_str()) {
                    ("mention" | "user_message", "im") => {
                        let sid = req.session_id.clone().ok_or(Invalid)?;
                        if session.as_ref() != Some(&sid) || actor != route.sender_id {
                            return Err(Forbidden);
                        }
                        if req.payload["text"]
                            .as_str()
                            .is_none_or(|v| v.trim().is_empty())
                        {
                            return Err(Invalid);
                        }
                        req.payload
                            .as_object_mut()
                            .ok_or(Invalid)?
                            .retain(|name, _| {
                                matches!(name.as_str(), "text" | "reply_to_message_id")
                            });
                        if req.event_type == "mention" {
                            Some(EventKind::Mention { session_id: sid })
                        } else {
                            Some(EventKind::UserMessage { session_id: sid })
                        }
                    }
                    ("approval_reply", "callback") => {
                        let id = field(&req.payload, "callback_anchor_id")?.to_owned();
                        let decision = field(&req.payload, "decision")?.to_owned();
                        if !matches!(decision.as_str(), "allow" | "deny") {
                            return Err(Invalid);
                        }
                        if let Some(s) = session {
                            if req.session_id.as_ref().is_some_and(|r| r != &s) {
                                return Err(Forbidden);
                            }
                            req.session_id = Some(s);
                        } else if req.session_id.is_some() {
                            return Err(Forbidden);
                        }
                        req.payload =
                            serde_json::json!({"callback_anchor_id":id,"decision":decision});
                        callback = Some((
                            id,
                            actor,
                            if decision == "allow" {
                                Decision::Allow
                            } else {
                                Decision::Deny
                            },
                        ));
                        None
                    }
                    ("schedule_fire" | "followup_fire", _) => return Err(Forbidden),
                    _ => return Err(Invalid),
                };
                (
                    kind,
                    key(("gateway", id_domain, channel, bot, &req.source_type)),
                )
            }
        };
        if self.deps.inbox.instance() != &self.instance {
            return Err(IngressError::Unavailable);
        }
        let source = SourceRecord {
            instance: self.instance.clone(),
            key: key((&self.instance, scope, &req.event_id)),
            principal,
            session_id: req.session_id.clone(),
            fingerprint: key((&req.event_type, &route, &req.payload)),
        };
        if self.deps.inbox.lookup(&source).await? {
            return Ok(None);
        }
        let kind = if let Some((id, actor, decision)) = callback {
            let binding = self.resolve(&req, &route, &id, true).await?;
            let policy = binding.policy.ok_or(Forbidden)?;
            let call_id = binding.target.call_id.ok_or(Forbidden)?;
            if !policy.valid() || !policy.authorized_approvers.contains(&actor) {
                tracing::warn!(trace_id=%req.trace_id,actor=%source.principal,"approval denied");
                return Err(Forbidden);
            }
            let session_id = binding.target.session_id;
            req.payload = serde_json::json!({"callback_anchor_id":id,"decision":decision,"call_id":call_id,"actor_id":actor});
            approval = Some(Approval {
                actor_id: actor,
                decision,
                policy_version: policy.policy_version,
                callback_anchor_id: id,
                target_scope: route.ordering_key(&req.agent_id),
            });
            EventKind::ApprovalReply {
                session_id,
                call_id,
            }
        } else {
            if req.payload.get("reply_to_message_id").is_some() {
                self.resolve(
                    &req,
                    &route,
                    field(&req.payload, "reply_to_message_id")?,
                    false,
                )
                .await?;
            }
            kind.ok_or(Invalid)?
        };
        let event = Event {
            agent_id: req.agent_id,
            event_id: req.event_id,
            kind,
            source_type: req.source_type,
            source_metadata: serde_json::to_vec(&req.source_metadata).map_err(|_| Invalid)?,
            payload: serde_json::to_vec(&req.payload).map_err(|_| Invalid)?,
            created_at: req.created_at.into(),
            trace_id: req.trace_id,
        };
        Ok(Some(Admission {
            event,
            source,
            approval,
        }))
    }
}

impl<I: InboxWriter, C: ReplyLookup, W: Wake + Send + Sync> ApiHandler for Handler<I, C, W> {
    type Request = (Caller, Request);
    type Error = IngressError;
    async fn handle(&self, (caller, req): Self::Request) -> Result<EnqueueResult, IngressError> {
        let audit = if let Caller::Gateway { actor, .. } = &caller
            && req.event_type == "approval_reply"
        {
            Some((
                req.trace_id.clone(),
                key((&self.instance, actor)),
                key((&self.instance, &req.payload["callback_anchor_id"])),
            ))
        } else {
            None
        };
        let prepared = self.prepare(caller, req).await;
        if let Some((trace_id, actor, anchor)) = audit.as_ref() {
            match &prepared {
                Err(reason) => tracing::warn!(%trace_id,%actor,%anchor,%reason,"approval rejected"),
                Ok(None) => tracing::info!(%trace_id,%actor,%anchor,"approval replay"),
                _ => {}
            }
        }
        let Some(admission) = prepared? else {
            return Ok(EnqueueResult::Duplicate);
        };
        let audit = admission.approval.as_ref().map(|p| {
            (
                key((&self.instance, &admission.event.kind)),
                key((&self.instance, &p.actor_id)),
                p.decision,
                admission.event.trace_id.clone(),
            )
        });
        let result = self.deps.inbox.enqueue(admission).await;
        if let Some((call, actor, decision, trace_id)) = audit {
            tracing::info!(%trace_id, %call, %actor, ?decision, outcome=?result, "approval admission");
        }
        let result = result?;
        if result == EnqueueResult::Accepted
            && self.deps.wake.try_wake(&self.instance.agent_id).is_err()
        {
            crate::metrics::inc(&crate::metrics::METRICS.wake_failed_total);
            tracing::warn!("worker wake unavailable, persisted event will be polled");
        }
        Ok(result)
    }
}

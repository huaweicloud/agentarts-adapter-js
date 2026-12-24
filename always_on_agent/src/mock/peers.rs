use super::FileBucket;
use crate::{
    api_handler::{Authenticator, Caller, IngressError},
    async_delivery::outbox::{Kind, Message},
    bucket::{StoreError, change, load},
    correlation::Anchor,
    delivery::{Instance, key, valid_id},
    dispatcher::{Channel, Connector, Failure, Receipt, RouteCheck, RouteError},
};
use axum::http::HeaderMap;
use std::{env, io};

#[derive(Clone)]
pub struct MockPlatform {
    pub bucket: FileBucket,
    pub artifact_until: chrono::DateTime<chrono::Utc>,
    pub instance: Instance,
    pub channel: String,
    pub bot: String,
}

/// 仅供回环端口使用。模拟网关已验签的声明，不做真实渠道认证。
impl Authenticator for MockPlatform {
    async fn verify(&self, h: &HeaderMap, _: &[u8]) -> Result<Caller, IngressError> {
        let header = |name: &str| {
            h.get(name)
                .and_then(|v| v.to_str().ok())
                .filter(|s| valid_id(s))
        };
        let t = header("x-mock-time")
            .and_then(|v| v.parse::<i64>().ok())
            .ok_or(IngressError::Unauthenticated)?;
        if chrono::Utc::now().timestamp().abs_diff(t) > 300 {
            return Err(IngressError::Unauthenticated);
        }
        match header("x-mock-caller") {
            Some("gateway") => Ok(Caller::Gateway {
                instance: self.instance.clone(),
                actor: header("x-mock-user")
                    .ok_or(IngressError::Unauthenticated)?
                    .into(),
                session: header("x-mock-session").map(str::to_owned),
                channel: self.channel.clone(),
                bot: self.bot.clone(),
                id_domain: header("x-mock-domain").unwrap_or("gateway-default").into(),
            }),
            Some("timer") => Ok(Caller::Timer {
                registration_domain: header("x-mock-domain").unwrap_or("timer-default").into(),
                instance: self.instance.clone(),
            }),
            _ => Err(IngressError::Unauthenticated),
        }
    }
}
impl RouteCheck for MockPlatform {
    async fn check_artifact(&self, m: &Message, id: &str) -> Result<(), RouteError> {
        let r = &m.delivery_metadata;
        if id == "report-demo-01"
            && self.artifact_until > chrono::Utc::now()
            && r.tenant_id == "tenant-demo"
            && m.agent_id == "agent-a"
            && r.channel_id == "binding-2"
            && r.bot_id == "bot-4"
            && r.conversation_id == "chat-8"
            && r.thread_id.as_deref() == Some("thread-3")
        {
            Ok(())
        } else {
            Err(RouteError::Denied("artifact_denied"))
        }
    }
    async fn check(&self, m: &Message) -> Result<(), RouteError> {
        let r = &m.delivery_metadata;
        if r.bot_id != self.bot
            || r.channel_id != self.channel
            || self.instance.agent_id != m.agent_id
            || self.instance.tenant_id != r.tenant_id
        {
            return Err(RouteError::Target(
                crate::async_delivery::outbox::TargetLoss::BindingDisabled,
            ));
        }
        if m.kind == Kind::Approval
            && !super::Queues::new(self.bucket.clone(), self.instance.clone())
                .approval_active(m)
                .await
                .map_err(|_| {
                    RouteError::Unavailable("approval_unavailable", std::time::Duration::ZERO)
                })?
        {
            return Err(RouteError::Denied("approval_not_pending"));
        }
        Ok(())
    }
}

pub fn settings() -> io::Result<(MockPlatform, FileBucket)> {
    let dir = env::var_os("AOA_MOCK_DIR")
        .filter(|v| !v.is_empty())
        .ok_or_else(|| io::Error::other(
            "Set AOA_MOCK_DIR explicitly for local simulation. No production adapters configured."
        ))?;
    let setting = |name: &str, default: &str| {
        let s = env::var(name).unwrap_or_else(|_| default.into());
        if !valid_id(&s) {
            return Err(io::Error::other("invalid mock configuration"));
        }
        Ok(s)
    };
    let bucket = FileBucket::open(dir)?;
    let platform = MockPlatform {
        bucket: bucket.clone(),
        artifact_until: chrono::Utc::now() + chrono::Duration::minutes(30),
        instance: Instance {
            tenant_id: setting("AOA_TENANT_ID", "tenant-demo")?,
            agent_id: setting("AOA_AGENT_ID", "agent-a")?,
        },
        channel: setting("AOA_CHANNEL_ID", "binding-2")?,
        bot: setting("AOA_BOT_ID", "bot-4")?,
    };
    Ok((platform, bucket))
}

#[derive(Clone)]
pub struct MockColink(pub FileBucket);

fn slot(m: &Message) -> String {
    key((
        "mock-colink",
        &m.delivery_metadata.tenant_id,
        &m.agent_id,
        &m.message_id,
    ))
}
impl Connector for MockColink {
    type Error = Failure;
    async fn deliver(&self, m: &Message) -> Result<Receipt, Failure> {
        let remote_id = format!("mock-{}", m.message_id);
        let id = if m.kind == Kind::Approval {
            let payload: serde_json::Value = serde_json::from_slice(&m.payload)
                .map_err(|_| Failure::Permanent("invalid_payload"))?;
            payload["callback_anchor_id"]
                .as_str()
                .ok_or(Failure::Permanent("missing_anchor"))?
                .to_owned()
        } else {
            remote_id.clone()
        };
        let receipt = Receipt {
            remote_id,
            anchor: Some(Anchor {
                scope: m.ordering_key(),
                channel: "colink".into(),
                anchor_id: id,
            }),
        };
        let saved = change(
            &self.0,
            &slot(m),
            |old: Option<Receipt>| -> Result<_, StoreError> {
                let r = old.unwrap_or_else(|| receipt.clone());
                Ok((r.clone(), r))
            },
        )
        .await
        .map_err(|_| Failure::Unknown)?;
        tracing::info!(remote_id=%saved.remote_id,message_id=%m.message_id,"mock Colink accepted");
        Ok(saved)
    }
}
impl Channel for MockColink {
    async fn reconcile(&self, m: &Message) -> Result<Receipt, Failure> {
        load(&self.0, &slot(m))
            .await
            .map_err(|_| Failure::Unknown)?
            .1
            .ok_or(Failure::Unknown)
    }
}

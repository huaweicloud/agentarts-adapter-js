//! 暂定的渠道 HTTP 边界，真实路径、回执、限流和幂等能力需联调确认。
use super::{Channel, Connector, Failure, Receipt};
use crate::{
    async_delivery::outbox::{Message, Target},
    correlation::Anchor,
    delivery::valid_id,
};
use reqwest::{Client, StatusCode, Url};
use serde_json::{Value, json};
use std::time::Duration;

// 不能把平台规定的等待时间截短后提前重发。超过自动等待预算的限流进入可见死信。
const MAX_RETRY_AFTER: Duration = Duration::from_secs(3600);

fn rate_limit(value: Option<&str>) -> Failure {
    let raw = value.unwrap_or_default().trim();
    let wait = if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
        // 超过 u64 范围的十进制秒数也属于超限，不能按缺少头部重试。
        Duration::from_secs(raw.parse().unwrap_or(u64::MAX))
    } else {
        chrono::DateTime::parse_from_rfc2822(raw)
            .ok()
            .and_then(|dt| (dt.to_utc() - chrono::Utc::now()).to_std().ok())
            .unwrap_or_default()
    };
    if wait > MAX_RETRY_AFTER {
        Failure::Permanent("retry_after_exceeds_limit")
    } else {
        Failure::Retry("channel_rate_limit", wait)
    }
}

pub struct Colink {
    base: Url,
    client: Client,
    query_enabled: bool,
}

fn matches_scope(m: &Message, scope: &Value) -> bool {
    let r = &m.delivery_metadata;
    let mut fields = vec![
        r.tenant_id.as_str(),
        &m.agent_id,
        &r.channel_id,
        &r.bot_id,
        &r.conversation_id,
    ];
    if let Some(thread) = &r.thread_id {
        fields.push(thread)
    }
    scope == &m.ordering_key()
        || (fields.iter().all(|s| !s.contains('/')) && scope == &fields.join("/"))
}

fn matches_target(m: &Message, body: &Value) -> bool {
    let r = &m.delivery_metadata;
    for (k, v) in [
        ("tenant_id", &r.tenant_id),
        ("agent_id", &m.agent_id),
        ("channel_id", &r.channel_id),
        ("bot_id", &r.bot_id),
        ("conversation_id", &r.conversation_id),
        ("channel", &r.provider),
        ("provider", &r.provider),
    ] {
        if body.get(k).is_some_and(|s| s != v) {
            return false;
        }
    }
    if let Some(thread) = body.get("thread_id")
        && !(thread.is_null() && r.thread_id.is_none()
            || thread.is_string() && thread.as_str() == r.thread_id.as_deref())
    {
        return false;
    }
    body.get("scope")
        .is_none_or(|scope| matches_scope(m, scope))
}

// 只把已经核对过的真实锚点持久化。缺少或矛盾的目标信息保留远端 ID 等待核对。
fn receipt_anchor(m: &Message, remote: &str, body: &Value) -> Option<Anchor> {
    let card = matches!(m.target, Target::ImCard { .. });
    let a = body.get("anchor")?;
    if !matches_target(m, body)
        || !matches_target(m, a)
        || a["kind"] != if card { "card" } else { "message" }
        || a["channel"] != m.delivery_metadata.provider
        || !matches_scope(m, &a["scope"])
    {
        return None;
    }
    let id = a["anchor_id"].as_str().filter(|s| valid_id(s))?;
    if card {
        let p: Value = serde_json::from_slice(&m.payload).ok()?;
        if p["callback_anchor_id"] != id {
            return None;
        }
    } else if id != remote {
        return None;
    }
    Some(Anchor {
        scope: m.ordering_key(),
        channel: m.delivery_metadata.provider.clone(),
        anchor_id: id.into(),
    })
}
impl Colink {
    /// base 来自部署白名单配置，不能使用消息内地址。真实凭据由出口代理注入。
    pub fn new(base: Url, query_enabled: bool, timeout: Duration) -> Result<Self, Failure> {
        let local = base
            .host_str()
            .is_some_and(|h| h == "127.0.0.1" || h == "[::1]");
        if timeout.is_zero()
            || !(base.scheme() == "https" || base.scheme() == "http" && local)
            || base.host_str().is_none()
            || base.query().is_some()
            || base.fragment().is_some()
            || !base.username().is_empty()
            || base.password().is_some()
            || !base.path().ends_with('/')
        {
            return Err(Failure::Permanent("invalid_endpoint"));
        }
        let client = Client::builder()
            .retry(reqwest::retry::never())
            .redirect(reqwest::redirect::Policy::none())
            .timeout(timeout)
            .build()
            .map_err(|_| Failure::Permanent("client_config"))?;
        Ok(Self {
            base,
            client,
            query_enabled,
        })
    }
    async fn receipt(
        m: &Message,
        mut res: reqwest::Response,
        query: bool,
    ) -> Result<Receipt, Failure> {
        let status = res.status();
        if !matches!(status, StatusCode::OK | StatusCode::CREATED) {
            return Err(Failure::Unknown);
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|_| Failure::Unknown)? {
            if bytes.len() + chunk.len() > 65536 {
                return Err(Failure::Unknown);
            }
            bytes.extend_from_slice(&chunk);
        }
        let body: Value = crate::json::decode(&bytes).map_err(|_| Failure::Unknown)?;
        if body["message_id"] != m.message_id
            || body.get("error").is_some_and(|v| !v.is_null())
            || body.get("final").is_some_and(|v| v != true)
        {
            return Err(Failure::Unknown);
        }
        // 只有已启用的权威查询明确给出终态未投递，才能转普通退避。
        if query
            && body["status"] == "not_delivered"
            && body.get("remote_id").is_none()
            && body.get("anchor").is_none()
            && body["final"] == true
            && matches_scope(m, &body["scope"])
            && matches_target(m, &body)
        {
            return Err(Failure::NotDelivered);
        }
        if body.get("status").is_some_and(|s| s != "delivered") {
            return Err(Failure::Unknown);
        }
        let remote = body["remote_id"]
            .as_str()
            .filter(|s| valid_id(s))
            .ok_or(Failure::Unknown)?;
        Ok(Receipt {
            remote_id: remote.into(),
            anchor: receipt_anchor(m, remote, &body),
        })
    }
}

impl Connector for Colink {
    type Error = Failure;
    async fn deliver(&self, m: &Message) -> Result<Receipt, Failure> {
        super::service::binding(m).map_err(|_| Failure::Permanent("invalid_payload"))?;
        let route = &m.delivery_metadata;
        let payload: Value = serde_json::from_slice(&m.payload)
            .map_err(|_| Failure::Permanent("invalid_payload"))?;
        let mut body = json!({"message_id":m.message_id,"scope":m.ordering_key(),"channel_id":route.channel_id,
            "bot_id":route.bot_id,"conversation_id":route.conversation_id,"thread_id":route.thread_id,
            "text":payload["text"]});
        let path = match m.target {
            Target::ImMessage { .. } => {
                // 由受信任的产物服务解析为短期受控链接，不直接使用模型提供的 URL。
                if let Some(reference) = payload.get("artifact_ref") {
                    if !reference.as_str().is_some_and(|s| {
                        valid_id(s)
                            && !matches!(s, "." | "..")
                            && s.bytes().all(|b| {
                                b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.')
                            })
                    }) {
                        return Err(Failure::Permanent("invalid_artifact"));
                    }
                    body["artifact_ref"] = reference.clone();
                }
                "messages"
            }
            Target::ImCard { .. } => {
                body["callback_anchor_id"] = payload["callback_anchor_id"].clone();
                body["expires_at"] = payload["expires_at"].clone();
                "cards"
            }
            _ => return Err(Failure::Permanent("unsupported_target")),
        };
        let url = self
            .base
            .join(path)
            .map_err(|_| Failure::Permanent("invalid_endpoint"))?;
        let res = self
            .client
            .post(url)
            .json(&body)
            .send()
            .await
            .map_err(|e| {
                if e.is_connect() {
                    Failure::Retry("connect", Duration::ZERO)
                } else {
                    Failure::Unknown
                }
            })?;
        match res.status() {
            code if code.is_success() => Self::receipt(m, res, false).await,
            StatusCode::TOO_MANY_REQUESTS => Err(rate_limit(
                res.headers()
                    .get("retry-after")
                    .and_then(|x| x.to_str().ok()),
            )),
            StatusCode::GONE => Err(Failure::Target(
                crate::async_delivery::outbox::TargetLoss::TargetGone,
            )),
            StatusCode::BAD_REQUEST
            | StatusCode::UNAUTHORIZED
            | StatusCode::FORBIDDEN
            | StatusCode::NOT_FOUND
            | StatusCode::UNPROCESSABLE_ENTITY => Err(Failure::Permanent("channel_rejected")),
            _ => Err(Failure::Unknown),
        }
    }
}
impl Channel for Colink {
    async fn reconcile(&self, m: &Message) -> Result<Receipt, Failure> {
        if !self.query_enabled {
            return Err(Failure::Unknown);
        }
        let url = self.base.join("deliveries").map_err(|_| Failure::Unknown)?;
        let res = self
            .client
            .get(url)
            .query(&[
                ("message_id", &m.message_id),
                ("scope", &m.ordering_key()),
                ("channel_id", &m.delivery_metadata.channel_id),
                ("bot_id", &m.delivery_metadata.bot_id),
            ])
            .send()
            .await
            .map_err(|_| Failure::Unknown)?;
        // 查询暂时不可见不能证明之前的请求未送达。
        if !res.status().is_success() {
            return Err(Failure::Unknown);
        }
        Self::receipt(m, res, true).await
    }
}

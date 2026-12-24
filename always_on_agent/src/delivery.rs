//! 仅共享路由、作用域和稳定标识。来源扩展需要在适配器中显式映射。
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Instance {
    pub tenant_id: String,
    pub agent_id: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Route {
    pub tenant_id: String,
    pub provider: String,
    pub channel_id: String,
    pub bot_id: String,
    pub conversation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub sender_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_message_id: Option<String>,
}

pub fn valid_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 512 && !s.chars().any(|c| c.is_control() || c.is_whitespace())
}

/// 使用带边界的 JSON 元组，避免任意 ID 中的分隔符导致键碰撞。
pub(crate) fn key(parts: impl Serialize) -> String {
    let bytes = serde_json::to_vec(&parts).expect("internal key fields serialize");
    format!("{:x}", Sha256::digest(bytes))
}

impl Route {
    pub fn valid(&self) -> bool {
        self.provider == "colink"
            && [
                &self.tenant_id,
                &self.channel_id,
                &self.bot_id,
                &self.conversation_id,
                &self.sender_id,
            ]
            .iter()
            .all(|s| valid_id(s))
            && self.thread_id.as_deref().is_none_or(valid_id)
            && self.source_message_id.as_deref().is_none_or(valid_id)
    }
    pub fn ordering_key(&self, agent: &str) -> String {
        key((
            &self.tenant_id,
            agent,
            &self.provider,
            &self.channel_id,
            &self.bot_id,
            &self.conversation_id,
            &self.thread_id,
        ))
    }
}

/// 可靠队列与账本只能服务构造时绑定的租户和 Agent。
pub trait InstanceBound {
    fn instance(&self) -> &Instance;
}

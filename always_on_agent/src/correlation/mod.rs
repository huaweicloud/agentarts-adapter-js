//! 投递成功时登记锚点，入站回复时按可信身份范围和通道反查。

mod store;
pub use store::{Binding, Bindings, ReplyLookup, ReplyRegistry, ResolveError};

#[derive(Debug, Clone, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct Anchor {
    pub scope: String,
    pub channel: String,
    pub anchor_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ReplyTarget {
    pub agent_id: String,
    pub session_id: String,
    pub call_id: Option<String>,
}

#[cfg(test)]
mod tests;

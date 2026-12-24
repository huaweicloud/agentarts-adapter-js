//! 按既定目标执行投递，维护重试、投递记录和回链。

use crate::async_delivery::outbox::Message;
use crate::correlation::Anchor;

pub mod colink;
mod ledger;
pub mod ordering;
mod review;
mod runtime;
pub use review::{Audit, ReviewSource, Verdict, VerifiedReview};
mod service;
pub use ledger::{
    Attempt, Evidence, Ledger, LedgerError, LedgerStore, Progress, StoreToken, Transition,
};
pub use service::{
    Channel, DispatchConfig, DispatchError, Dispatcher, Failure, RouteCheck, RouteError, Step,
};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct Receipt {
    pub remote_id: String,
    pub anchor: Option<Anchor>,
}

pub trait Connector {
    type Error;

    fn deliver(
        &self,
        message: &Message,
    ) -> impl Future<Output = Result<Receipt, Self::Error>> + Send;
}

#[cfg(test)]
mod tests;

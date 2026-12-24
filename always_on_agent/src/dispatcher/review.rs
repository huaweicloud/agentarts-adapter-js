//! 人工核对只读取已鉴权的工单结论。没有 HTTP 写入口或强制重发入口。
use super::{
    Channel, DispatchError, Dispatcher, Evidence, Ledger, LedgerError, Receipt, RouteCheck, Step,
    Transition,
    service::{InFlight, backoff, expected_anchor},
};
use crate::{
    async_delivery::outbox::{Message, OutboxConsumer},
    correlation::ReplyRegistry,
    delivery::{key, valid_id},
};
use serde::{Deserialize, Serialize};
use std::time::SystemTime;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub enum Verdict {
    Delivered(Receipt),
    ConfirmedAbsent,
}

/// 工单与本次发送、原消息和目标绑定，凭据及工单正文不进入 Ledger。
pub struct VerifiedReview {
    pub operator_id: String,
    pub evidence_ref: String,
    pub fingerprint: String,
    pub message_id: String,
    pub attempt: u32,
    pub verdict: Verdict,
}
pub trait ReviewSource: Send + Sync {
    /// 实现方须验证操作者、权限及平台证据。无法证实时返回 None。
    fn verified(&self, message: &Message) -> impl Future<Output = Option<VerifiedReview>> + Send;
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Audit {
    pub operator_key: String,
    pub evidence_ref: String,
    pub at: SystemTime,
    pub attempt: u32,
    pub verdict: Verdict,
}

impl<O: OutboxConsumer, C: ReplyRegistry, L: Ledger, T: Channel, R: RouteCheck>
    Dispatcher<O, C, L, T, R>
{
    /// 只处理 Held。进程中断后普通恢复流程读取已持久化的决定，不重新执行工单。
    pub async fn review_held(
        &self,
        id: &str,
        source: &impl ReviewSource,
    ) -> Result<Step, DispatchError> {
        use crate::metrics::{METRICS, inc};
        self.check_instance()?;
        let result = self.apply_review(id, source).await;
        match result {
            Ok(Step::Delivered) => inc(&METRICS.review_delivered_total),
            Ok(Step::Dead) => inc(&METRICS.review_dead_total),
            Ok(Step::Retry) => inc(&METRICS.review_retry_total),
            Ok(Step::Held) | Err(_) => inc(&METRICS.review_rejected_total),
            Ok(Step::Idle) => {}
        }
        result
    }
    async fn apply_review(
        &self,
        id: &str,
        source: &impl ReviewSource,
    ) -> Result<Step, DispatchError> {
        let Some(mut d) = self
            .outbox
            .claim_held(&self.config.instance.agent_id, id)
            .await
            .map_err(|_| DispatchError::Queue)?
        else {
            return Ok(Step::Idle);
        };
        let m = &d.message;
        if m.message_id != id
            || m.agent_id != self.config.instance.agent_id
            || m.delivery_metadata.tenant_id != self.config.instance.tenant_id
        {
            return Err(DispatchError::Queue);
        }
        if !d.reconcile_only {
            return self.hold(&d, "review_requires_reconciliation").await;
        }
        let mut a = match self.ledger.begin(&d).await {
            Err(LedgerError::Missing | LedgerError::Conflict) => {
                return self.hold(&d, "review_evidence_conflict").await;
            }
            other => other?,
        };
        if !self.restore_backup(&d, &mut a).await? {
            return self.hold(&d, "receipt_conflict").await;
        }
        let Ok(Some(r)) = tokio::time::timeout(self.config.io_timeout, source.verified(m)).await
        else {
            return self.hold(&d, "review_not_verified").await;
        };
        let valid = match (&a.progress.evidence, &r.verdict) {
            (Evidence::Unknown | Evidence::Sending, Verdict::ConfirmedAbsent) => true,
            (Evidence::Sent(old), Verdict::Delivered(found))
                if old.remote_id != found.remote_id || old.anchor.is_some() =>
            {
                false
            }
            (
                Evidence::Unknown | Evidence::Sending | Evidence::Sent(_),
                Verdict::Delivered(found),
            ) => {
                valid_id(&found.remote_id)
                    && found.anchor.as_ref() == Some(&expected_anchor(m, &found.remote_id)?)
            }
            _ => false,
        };
        if !valid
            || r.message_id != id
            || r.fingerprint != m.fingerprint()
            || r.attempt != a.progress.sends
            || !valid_id(&r.operator_id)
            || !valid_id(&r.evidence_ref)
            || a.progress
                .reviews
                .iter()
                .any(|e| e.evidence_ref == r.evidence_ref)
        {
            return self.hold(&d, "review_evidence_conflict").await;
        }
        d.attempt_count = a.progress.sends;
        self.refresh(&mut d).await?;
        let audit = Audit {
            operator_key: key((&self.config.instance, r.operator_id)),
            evidence_ref: r.evidence_ref,
            at: SystemTime::now(),
            attempt: r.attempt,
            verdict: r.verdict,
        };
        self.ledger
            .advance(&mut a, Transition::Reviewed(audit))
            .await?;
        let mut d = InFlight::new(d);
        match a.progress.evidence.clone() {
            Evidence::Sent(receipt) => self.link(&mut d, &mut a, receipt).await,
            Evidence::Retry { at, reason } => self.retry(&mut d, at, &reason).await,
            Evidence::Dead(reason) => self.dead(&mut d, reason).await,
            _ => Err(LedgerError::Invalid.into()),
        }
    }
}

impl Audit {
    pub(super) fn outcome(&self, previous: &Evidence) -> Result<Evidence, LedgerError> {
        match (previous, &self.verdict) {
            (Evidence::Unknown | Evidence::Sending, Verdict::ConfirmedAbsent) => {
                let reason = "review_confirmed_not_delivered".to_string();
                Ok(match backoff(self.attempt, std::time::Duration::ZERO) {
                    Some(delay) => Evidence::Retry {
                        at: self.at.checked_add(delay).ok_or(LedgerError::Invalid)?,
                        reason,
                    },
                    None => Evidence::Dead(reason.into()),
                })
            }
            (Evidence::Sent(old), Verdict::Delivered(r))
                if old.remote_id != r.remote_id || old.anchor.is_some() =>
            {
                Err(LedgerError::Invalid)
            }
            (Evidence::Unknown | Evidence::Sending | Evidence::Sent(_), Verdict::Delivered(r))
                if valid_id(&r.remote_id) && r.anchor.is_some() =>
            {
                Ok(Evidence::Sent(r.clone()))
            }
            _ => Err(LedgerError::Invalid),
        }
    }
}

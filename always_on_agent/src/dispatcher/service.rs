use super::{Attempt, Connector, Evidence, Ledger, LedgerError, Receipt, Transition};
use crate::metrics::{self, METRICS, inc};
use crate::{
    async_delivery::outbox::{
        Delivery, Kind, Message, OutboxConsumer, SendPermit, StopReason, Target, TargetLoss,
    },
    correlation::{Anchor, Binding, ReplyRegistry, ReplyTarget, ResolveError},
    delivery::{Instance, valid_id},
};
use std::time::{Duration, SystemTime};

#[derive(Debug, thiserror::Error)]
pub enum Failure {
    #[error("destination invalid: {0:?}")]
    Target(TargetLoss),
    #[error("explicitly undelivered: {0}")]
    Retry(&'static str, Duration),
    #[error("rejected: {0}")]
    Permanent(&'static str),
    /// 仅限按消息及目标核实、且不会再转为成功的终态查询。
    #[error("confirmed_not_delivered")]
    NotDelivered,
    #[error("delivery uncertain")]
    Unknown,
}
pub trait Channel: Connector<Error = Failure> + Send + Sync {
    /// 只读核对，任何情况下都不能在这里发起投递。
    fn reconcile(&self, _: &Message) -> impl Future<Output = Result<Receipt, Failure>> + Send {
        async { Err(Failure::Unknown) }
    }
}
#[derive(Debug, thiserror::Error)]
pub enum RouteError {
    #[error("destination invalid: {0:?}")]
    Target(TargetLoss),
    #[error("permission check deferred: {0}")]
    Unavailable(&'static str, Duration),
    #[error("route denied: {0}")]
    Denied(&'static str),
}

pub trait RouteCheck: Send + Sync {
    /// 按当前目标核验产物授权和有效期。未配置可信解析器时禁止转发引用。
    fn check_artifact(
        &self,
        _: &Message,
        _: &str,
    ) -> impl Future<Output = Result<(), RouteError>> + Send {
        async { Err(RouteError::Denied("artifact_unavailable")) }
    }
    /// 调用前重新验证配置、身份和目标，临时不可用时不得发送。
    fn check(&self, m: &Message) -> impl Future<Output = Result<(), RouteError>> + Send;
}

#[derive(Debug, thiserror::Error)]
pub enum DispatchError {
    #[error("dispatch_timeout")]
    Timeout,
    #[error("lease or queue unavailable")]
    Queue,
    #[error(transparent)]
    Ledger(#[from] LedgerError),
    #[error(transparent)]
    Correlation(#[from] ResolveError),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Step {
    Idle,
    Delivered,
    Retry,
    Dead,
    Held,
}

/// 仅在本次投递内共享同一代租约的最新期限。回执和尝试号始终由处理流程独占。
pub(super) struct InFlight {
    row: Delivery,
    deadline: tokio::sync::watch::Sender<SystemTime>,
}

impl InFlight {
    pub(super) fn new(row: Delivery) -> Self {
        let (deadline, _) = tokio::sync::watch::channel(row.lease.expires_at);
        Self { row, deadline }
    }

    // 心跳与最终授权的响应可能乱序。只接收通过 id、generation 校验的续租结果。
    fn current(&mut self) -> &mut Delivery {
        self.row.lease.expires_at = self.row.lease.expires_at.max(*self.deadline.borrow());
        &mut self.row
    }
}

pub struct DispatchConfig {
    pub instance: Instance,
    pub concurrency: usize,
    pub poll_min: Duration,
    pub poll_max: Duration,
    pub renew_every: Duration,
    pub io_timeout: Duration,
    pub channel_timeout: Duration,
    pub attempt_timeout: Duration,
    pub drain_timeout: Duration,
    pub reconcile_interval: Duration,
}
impl DispatchConfig {
    pub fn validate(&self, lease: Duration) -> Result<(), &'static str> {
        if self.concurrency == 0 || self.poll_min.is_zero() || self.poll_min > self.poll_max {
            return Err("invalid concurrency or poll interval");
        }
        if self.renew_every.is_zero()
            || self.renew_every >= lease
            || self.io_timeout.is_zero()
            || self.channel_timeout.is_zero()
            || self.attempt_timeout <= self.io_timeout.max(self.channel_timeout)
            || self.drain_timeout.is_zero()
            || self.reconcile_interval.is_zero()
        {
            return Err("invalid dispatch lease, heartbeat or timeout configuration");
        }
        Ok(())
    }
    pub fn new(instance: Instance) -> Self {
        Self {
            instance,
            concurrency: 4,
            poll_min: Duration::from_secs(1),
            poll_max: Duration::from_secs(5),
            renew_every: Duration::from_secs(5),
            io_timeout: Duration::from_secs(10),
            channel_timeout: Duration::from_secs(10),
            attempt_timeout: Duration::from_secs(60),
            drain_timeout: Duration::from_secs(15),
            reconcile_interval: Duration::from_secs(30),
        }
    }
}

pub struct Dispatcher<O, C, L, T, R> {
    pub config: DispatchConfig,
    pub outbox: O,
    pub correlation: C,
    pub ledger: L,
    pub channel: T,
    pub routes: R,
}

pub(super) fn binding(m: &Message) -> Result<Binding, RouteError> {
    let invalid = RouteError::Denied("invalid_message");
    if !m.delivery_metadata.valid() || !valid_id(&m.session_id) || !valid_id(&m.message_id) {
        return Err(invalid);
    }
    let value: serde_json::Value =
        crate::json::decode(&m.payload).map_err(|_| RouteError::Denied("invalid_payload"))?;
    if value["text"].as_str().is_none_or(|s| s.trim().is_empty()) {
        return Err(invalid);
    }
    if let Some(v) = value.get("artifact_ref")
        && (m.kind != Kind::Final
            || !v.as_str().is_some_and(|s| {
                valid_id(s)
                    && !matches!(s, "." | "..")
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
            }))
    {
        return Err(RouteError::Denied("invalid_artifact"));
    }
    let mut target = ReplyTarget {
        agent_id: m.agent_id.clone(),
        session_id: m.session_id.clone(),
        call_id: None,
    };
    let policy = match &m.target {
        Target::ImMessage { thread_id }
            if m.kind != Kind::Approval
                && thread_id
                    == m.delivery_metadata
                        .thread_id
                        .as_deref()
                        .unwrap_or(&m.delivery_metadata.conversation_id) =>
        {
            None
        }
        Target::ImCard { recipient, call_id }
            if m.kind == Kind::Approval
                && valid_id(call_id)
                && recipient == &m.delivery_metadata.conversation_id
                && value["call_id"] == *call_id
                && value["callback_anchor_id"].as_str().is_some_and(valid_id) =>
        {
            let p: crate::async_delivery::worker::invocations::ApprovalPolicy =
                serde_json::from_value(value)
                    .map_err(|_| RouteError::Denied("missing_approval"))?;
            if !p.valid() {
                return Err(invalid);
            }
            target.call_id = Some(call_id.clone());
            Some(p)
        }
        _ => return Err(invalid),
    };
    Ok(Binding { target, policy })
}

pub(super) fn expected_anchor(m: &Message, remote_id: &str) -> Result<Anchor, ResolveError> {
    let id = if m.kind == Kind::Approval {
        let payload: serde_json::Value =
            serde_json::from_slice(&m.payload).map_err(|_| ResolveError::Conflict)?;
        payload["callback_anchor_id"]
            .as_str()
            .ok_or(ResolveError::Missing)?
            .to_owned()
    } else {
        remote_id.to_owned()
    };
    Ok(Anchor {
        scope: m.ordering_key(),
        channel: m.delivery_metadata.provider.clone(),
        anchor_id: id,
    })
}

pub(super) fn backoff(attempt: u32, minimum: Duration) -> Option<Duration> {
    let seconds = [10, 30, 60].get(attempt.checked_sub(1)? as usize)?;
    Some(Duration::from_secs(*seconds).max(minimum))
}

impl<O, C, L, T, R> Dispatcher<O, C, L, T, R>
where
    O: OutboxConsumer,
    C: ReplyRegistry,
    L: Ledger,
    T: Channel,
    R: RouteCheck,
{
    pub fn check_instance(&self) -> Result<(), DispatchError> {
        if self.outbox.instance() != &self.config.instance
            || self.ledger.instance() != &self.config.instance
        {
            return Err(DispatchError::Queue);
        }
        Ok(())
    }
    pub async fn step(&self) -> Result<Step, DispatchError> {
        self.check_instance()?;
        let Some(d) = self
            .outbox
            .claim_next(&self.config.instance.agent_id)
            .await
            .map_err(|_| DispatchError::Queue)?
        else {
            return Ok(Step::Idle);
        };
        self.deliver_leased(d).await
    }

    /// 渠道查询恢复后由对账任务定向调用，不通过入站 HTTP 暴露。
    pub async fn reconcile_held(&self, message_id: &str) -> Result<Step, DispatchError> {
        self.check_instance()?;
        let d = self
            .outbox
            .claim_held(&self.config.instance.agent_id, message_id)
            .await
            .map_err(|_| DispatchError::Queue)?;
        match d {
            Some(d) if d.reconcile_only => self.deliver_leased(d).await,
            Some(d) => self.hold(&d, "invalid_reconciliation_lease").await,
            None => Ok(Step::Idle),
        }
    }

    pub(super) async fn deliver_leased(&self, d: Delivery) -> Result<Step, DispatchError> {
        self.deliver_until(d, std::future::pending()).await
    }

    pub(super) async fn deliver_until(
        &self,
        d: Delivery,
        stop: impl Future<Output = ()>,
    ) -> Result<Step, DispatchError> {
        let message_id = &d.message.message_id;
        let trace_id = &d.message.trace_id;
        let seq = d.seq;
        let queued_ms = d.enqueued_at.elapsed().unwrap_or_default().as_millis() as u64;
        metrics::claim(queued_ms);
        // 总预算中断时也保留已收到的回执。取消内部 future 后使用同一租约，
        // 只允许条件写入备份，不续占已经移交的记录。
        let mut active = InFlight::new(d.clone());
        let result = tokio::select! {
            biased;
            step=tokio::time::timeout(self.config.attempt_timeout, self.with_heartbeat(&mut active))=>
                step.unwrap_or(Err(DispatchError::Timeout)),
            _=stop=>Err(DispatchError::Timeout)
        };
        let result =
            if result.is_err() && active.row.receipt_backup.is_some() && d.receipt_backup.is_none()
            {
                tokio::time::timeout(
                    self.config.io_timeout,
                    self.hold(active.current(), "receipt_store_failed"),
                )
                .await
                .unwrap_or(Err(DispatchError::Timeout))
            } else {
                result
            };
        tracing::info!(%message_id,%trace_id,seq,queued_ms,outcome=?result,"delivery outcome");
        match &result {
            Ok(Step::Delivered) => inc(&METRICS.delivered_total),
            Ok(Step::Dead) => inc(&METRICS.dead_total),
            Ok(Step::Retry) => inc(&METRICS.retry_total),
            Ok(Step::Held) => inc(&METRICS.held_total),
            Err(e) => {
                inc(&METRICS.dispatch_error_total);
                tracing::error!(error=%e,"delivery interrupted");
            }
            _ => {}
        }
        result
    }

    async fn with_heartbeat(&self, d: &mut InFlight) -> Result<Step, DispatchError> {
        let mut pulse = d.row.clone();
        let deadline = d.deadline.clone();
        let mut updates = deadline.subscribe();
        let mut registration = d.row.clone();
        let track = !d.row.reconcile_only && d.row.message.kind != Kind::Approval;
        let heartbeat = async {
            loop {
                let remaining = pulse
                    .lease
                    .expires_at
                    .duration_since(SystemTime::now())
                    .unwrap_or_default();
                let wait = self
                    .config
                    .renew_every
                    .min(remaining / 3)
                    .max(Duration::from_millis(1));
                tokio::time::sleep(wait).await;
                self.refresh(&mut pulse).await?;
                deadline.send_replace(pulse.lease.expires_at);
            }
        };
        // Bucket 慢写不能阻塞 Outbox 续租或渠道回执。只消费最新期限，投递结束即停止。
        let renew_registration = async {
            loop {
                updates.changed().await.map_err(|_| DispatchError::Queue)?;
                registration.lease.expires_at = *updates.borrow_and_update();
                let renewed = tokio::time::timeout(
                    self.config.io_timeout,
                    self.correlation.renew_message(&registration),
                )
                .await;
                if !matches!(renewed, Ok(Ok(_))) {
                    inc(&METRICS.link_failed_total);
                    tracing::warn!(message_id=%registration.message.message_id, "reply reservation renewal failed");
                }
            }
        };
        tokio::select! {
            biased;
            result = self.process(d) => result,
            result = heartbeat => result,
            result = renew_registration, if track => result,
        }
    }

    pub(super) async fn hold(
        &self,
        d: &Delivery,
        reason: &'static str,
    ) -> Result<Step, DispatchError> {
        self.outbox
            .hold(d, reason)
            .await
            .map_err(|_| DispatchError::Queue)?;
        tracing::error!(message_id=%d.message.message_id,reason,"delivery needs reconciliation");
        Ok(Step::Held)
    }

    pub(super) async fn refresh(&self, d: &mut Delivery) -> Result<(), DispatchError> {
        let lease = tokio::time::timeout(self.config.io_timeout, self.outbox.renew(d))
            .await
            .map_err(|_| DispatchError::Timeout)?
            .map_err(|_| DispatchError::Queue)?;
        if lease.id != d.lease.id
            || lease.generation != d.lease.generation
            || lease.expires_at <= SystemTime::now()
        {
            return Err(DispatchError::Queue);
        }
        d.lease = lease;
        Ok(())
    }

    pub(super) async fn retry(
        &self,
        d: &mut InFlight,
        at: SystemTime,
        reason: &str,
    ) -> Result<Step, DispatchError> {
        self.correlation.track_message(d.current(), false).await?;
        self.outbox
            .retry(d.current(), at, reason)
            .await
            .map_err(|_| DispatchError::Queue)?;
        tracing::warn!(message_id=%d.row.message.message_id,reason,?at,"delivery deferred");
        Ok(Step::Retry)
    }

    pub(super) async fn dead(
        &self,
        d: &mut InFlight,
        reason: impl Into<StopReason>,
    ) -> Result<Step, DispatchError> {
        let reason = reason.into();
        self.correlation.track_message(d.current(), false).await?;
        self.outbox
            .mark_dead(d.current(), &reason)
            .await
            .map_err(|_| DispatchError::Queue)?;
        tracing::error!(message_id=%d.row.message.message_id,reason=reason.code(),"dead letter");
        Ok(Step::Dead)
    }

    async fn query(&self, m: &Message) -> Result<Receipt, Failure> {
        inc(&METRICS.lookup_total);
        match tokio::time::timeout(self.config.channel_timeout, self.channel.reconcile(m)).await {
            Ok(Ok(r)) => Ok(r),
            Ok(Err(Failure::NotDelivered)) => {
                Err(Failure::Retry("confirmed_not_delivered", Duration::ZERO))
            }
            // 查询服务调用失败不能推出原投递失败。
            _ => Err(Failure::Unknown),
        }
    }

    async fn verify_target(&self, m: &Message) -> Result<(), RouteError> {
        self.routes.check(m).await?;
        let v: serde_json::Value = serde_json::from_slice(&m.payload)
            .map_err(|_| RouteError::Denied("invalid_payload"))?;
        if let Some(id) = v["artifact_ref"].as_str() {
            self.routes.check_artifact(m, id).await?
        }
        Ok(())
    }

    async fn check_route(
        &self,
        d: &mut InFlight,
        a: &mut Attempt<L::Token>,
    ) -> Result<Option<Step>, DispatchError> {
        let m = &d.row.message;
        let check = match binding(m) {
            Err(e) => Err(e),
            Ok(b)
                if b.policy
                    .as_ref()
                    .is_some_and(|p| p.expires_at <= chrono::Utc::now()) =>
            {
                Err(RouteError::Denied("expired_approval"))
            }
            Ok(b) => match tokio::time::timeout(self.config.io_timeout, self.verify_target(m))
                .await
                .unwrap_or(Err(RouteError::Unavailable(
                    "permission_timeout",
                    Duration::ZERO,
                ))) {
                Ok(()) if b.policy.is_some() => {
                    let anchor = expected_anchor(m, "")?;
                    match self
                        .correlation
                        .reserve_card(&anchor, &m.message_id, &b)
                        .await
                    {
                        Ok(()) => Ok(()),
                        Err(ResolveError::Conflict) => Err(RouteError::Denied("anchor_conflict")),
                        Err(e) => return Err(e.into()),
                    }
                }
                other => other,
            },
        };
        let (reason, min) = match check {
            Ok(()) => return Ok(None),
            Err(RouteError::Target(loss)) => {
                let reason = StopReason::Target(loss);
                self.ledger
                    .advance(a, Transition::Dead(reason.clone()))
                    .await?;
                return self.dead(d, reason).await.map(Some);
            }
            Err(RouteError::Denied(reason)) => {
                self.ledger
                    .advance(a, Transition::Dead(reason.into()))
                    .await?;
                return self.dead(d, reason).await.map(Some);
            }
            Err(RouteError::Unavailable(reason, min)) => (reason, min),
        };
        inc(&METRICS.precheck_deferred_total);
        // 暂时无法核权时没有发出渠道请求，单独退避，不消耗发送预算。
        let delay = backoff(a.progress.deferrals.min(2) + 1, min).ok_or(DispatchError::Queue)?;
        let at = SystemTime::now()
            .checked_add(delay)
            .ok_or(DispatchError::Queue)?;
        self.ledger
            .advance(
                a,
                Transition::Defer {
                    at,
                    reason: reason.into(),
                },
            )
            .await?;
        self.retry(d, at, reason).await.map(Some)
    }

    /// 人工和自动恢复共用同一组不可逆的回执合并约束。
    pub(super) async fn restore_backup(
        &self,
        d: &Delivery,
        a: &mut Attempt<L::Token>,
    ) -> Result<bool, DispatchError> {
        if let Some(proof) = &d.receipt_backup {
            match &a.progress.evidence {
                Evidence::Sending | Evidence::Unknown => {
                    // 上次已取得真实回执，但写入 Ledger 时失败。只补证，绝不重新投递。
                    self.ledger
                        .advance(a, Transition::Receipt(proof.clone()))
                        .await?;
                }
                Evidence::Sent(r)
                    if r.remote_id == proof.remote_id && (proof.anchor.is_none() || proof == r) => {
                }
                _ => return Ok(false),
            }
        }
        Ok(true)
    }

    // 首次条件写可能跨过原租约。后台心跳在写入完成前读到空槽属于正常情况，
    // 但发送流程必须拿到匹配当前代次和会话、且在写入返回时仍有效的期限。
    async fn confirm_reservation(&self, d: &mut InFlight) -> Result<SystemTime, DispatchError> {
        let until = tokio::time::timeout(
            self.config.io_timeout,
            self.correlation.renew_message(d.current()),
        )
        .await
        .map_err(|_| DispatchError::Timeout)??
        .ok_or(ResolveError::Missing)?;
        if until <= SystemTime::now() {
            return Err(ResolveError::Conflict.into());
        }
        Ok(until)
    }

    async fn authorize(
        &self,
        d: &mut InFlight,
        a: &mut Attempt<L::Token>,
    ) -> Result<Option<Step>, DispatchError> {
        let permit = tokio::time::timeout(
            self.config.io_timeout,
            self.outbox.authorize_send(d.current()),
        )
        .await
        .map_err(|_| DispatchError::Timeout)?
        .map_err(|_| DispatchError::Queue)?;
        match permit {
            SendPermit::Granted(lease)
                if lease.id == d.row.lease.id
                    && lease.generation == d.row.lease.generation
                    && lease.expires_at > SystemTime::now() =>
            {
                d.row.lease = lease
            }
            SendPermit::Granted(_) => return Err(DispatchError::Queue),
            SendPermit::Withdrawn => {
                self.ledger
                    .advance(a, Transition::Dead("approval_not_pending".into()))
                    .await?;
                return self.dead(d, "approval_not_pending").await.map(Some);
            }
        }
        Ok(None)
    }

    async fn process(&self, d: &mut InFlight) -> Result<Step, DispatchError> {
        if d.row.message.agent_id != self.config.instance.agent_id
            || d.row.message.delivery_metadata.tenant_id != self.config.instance.tenant_id
        {
            return Err(DispatchError::Queue);
        }
        let mut a = match self.ledger.begin(d.current()).await {
            Ok(a) => a,
            Err(LedgerError::Missing) => {
                return self.hold(d.current(), "missing_delivery_evidence").await;
            }
            Err(LedgerError::Conflict) => return self.dead(d, "message_id_conflict").await,
            Err(e) => return Err(e.into()),
        };
        d.row.attempt_count = a.progress.sends;
        if !self.restore_backup(&d.row, &mut a).await? {
            return self.hold(d.current(), "receipt_conflict").await;
        }
        let result = match a.progress.evidence.clone() {
            Evidence::Sent(receipt) => return self.repair(d, &mut a, receipt).await,
            Evidence::Deferred { at, reason } | Evidence::Retry { at, reason } => {
                return self.retry(d, at, &reason).await;
            }
            Evidence::Dead(reason) => return self.dead(d, reason).await,
            Evidence::Sending | Evidence::Unknown => self.query(&d.row.message).await,
            Evidence::Prepared => 'send: {
                if d.row.reconcile_only {
                    return self.hold(d.current(), "missing_delivery_evidence").await;
                }
                if let Some(step) = self.check_route(d, &mut a).await? {
                    return Ok(step);
                }
                self.correlation.track_message(d.current(), true).await?;
                self.refresh(d.current()).await?;
                let mut reserved_until = if d.row.message.kind == Kind::Approval {
                    None
                } else {
                    Some(self.confirm_reservation(d).await?)
                };
                self.ledger
                    .advance(&mut a, Transition::StartSending)
                    .await?;
                // Bucket 写入期间 Outbox 可能发生交接。失租后保留发送意图，交由新持有者核对。
                d.row.attempt_count = a.progress.sends;
                // 最终授权同时保存尝试号。Ledger 缺失时，有过外发资格的记录不能当作新消息。
                let mut rechecked = false;
                loop {
                    if let Some(step) = self.authorize(d, &mut a).await? {
                        return Ok(step);
                    }
                    if reserved_until.is_none_or(|until| until > SystemTime::now()) {
                        break;
                    }
                    // 账本或授权耗时超过预留窗口时，补一次确认并重新授权。
                    // 连续超时就按确定未发送退避，避免循环到整次投递超时。
                    if !rechecked {
                        rechecked = true;
                        if let Ok(until) = self.confirm_reservation(d).await {
                            reserved_until = Some(until);
                            continue;
                        }
                    }
                    break 'send Err(Failure::Retry("reservation_unconfirmed", Duration::ZERO));
                }
                if let Ok(b) = binding(&d.row.message)
                    && b.policy.is_some_and(|p| p.expires_at <= chrono::Utc::now())
                {
                    self.ledger
                        .advance(&mut a, Transition::Dead("expired_approval".into()))
                        .await?;
                    return self.dead(d, "expired_approval").await;
                }
                inc(&METRICS.channel_requests_total);
                match tokio::time::timeout(
                    self.config.channel_timeout,
                    self.channel.deliver(&d.row.message),
                )
                .await
                .unwrap_or(Err(Failure::Unknown))
                {
                    Err(Failure::Unknown | Failure::NotDelivered) => {
                        inc(&METRICS.unknown_total);
                        self.ledger.advance(&mut a, Transition::Unknown).await?;
                        self.query(&d.row.message).await
                    }
                    other => other,
                }
            }
        };
        tracing::info!(message_id=%d.row.message.message_id,trace_id=%d.row.message.trace_id,attempt=d.row.attempt_count,"outbound attempt");
        match result {
            Ok(mut receipt) if valid_id(&receipt.remote_id) => {
                if receipt.anchor.as_ref()
                    != Some(&expected_anchor(&d.row.message, &receipt.remote_id)?)
                {
                    receipt.anchor = None;
                }
                d.row.receipt_backup = Some(receipt.clone());
                match tokio::time::timeout(
                    self.config.io_timeout,
                    self.ledger
                        .advance(&mut a, Transition::Receipt(receipt.clone())),
                )
                .await
                {
                    Ok(Ok(())) => d.row.receipt_backup = None,
                    Ok(Err(LedgerError::Store(_))) | Err(_) => {
                        return self.hold(d.current(), "receipt_store_failed").await;
                    }
                    Ok(Err(e)) => return Err(e.into()),
                }
                self.link(d, &mut a, receipt).await
            }
            Ok(_) | Err(Failure::Unknown | Failure::NotDelivered) => {
                if a.progress.evidence != Evidence::Unknown {
                    self.ledger.advance(&mut a, Transition::Unknown).await?;
                }
                self.hold(d.current(), "unknown").await
            }
            Err(Failure::Retry(reason, minimum)) if d.row.attempt_count < 4 => {
                let delay = backoff(d.row.attempt_count, minimum).ok_or(DispatchError::Queue)?;
                let at = SystemTime::now()
                    .checked_add(delay)
                    .ok_or(DispatchError::Queue)?;
                self.ledger
                    .advance(
                        &mut a,
                        Transition::Retry {
                            at,
                            reason: reason.into(),
                        },
                    )
                    .await?;
                self.retry(d, at, reason).await
            }
            Err(Failure::Target(loss)) => {
                let reason = StopReason::Target(loss);
                self.ledger
                    .advance(&mut a, Transition::Dead(reason.clone()))
                    .await?;
                self.dead(d, reason).await
            }
            Err(Failure::Retry(reason, _) | Failure::Permanent(reason)) => {
                self.ledger
                    .advance(&mut a, Transition::Dead(reason.into()))
                    .await?;
                self.dead(d, reason).await
            }
        }
    }

    async fn repair(
        &self,
        d: &mut InFlight,
        a: &mut Attempt<L::Token>,
        mut receipt: Receipt,
    ) -> Result<Step, DispatchError> {
        // 已有成功证据。只接受同一 remote_id 的完整回链，查询失败或矛盾不得重新投递。
        if receipt.anchor.is_none() {
            let Ok(found) = self.query(&d.row.message).await else {
                inc(&METRICS.link_failed_total);
                return self.hold(d.current(), "missing_anchor").await;
            };
            if found.remote_id != receipt.remote_id
                || found.anchor.as_ref()
                    != Some(&expected_anchor(&d.row.message, &receipt.remote_id)?)
            {
                return self.hold(d.current(), "receipt_conflict").await;
            }
            self.ledger
                .advance(a, Transition::Receipt(found.clone()))
                .await?;
            receipt = found;
        }
        self.link(d, a, receipt).await
    }

    pub(super) async fn link(
        &self,
        d: &mut InFlight,
        a: &mut Attempt<L::Token>,
        receipt: Receipt,
    ) -> Result<Step, DispatchError> {
        if !a.progress.linked {
            let (Ok(target), Some(anchor)) = (binding(&d.row.message), receipt.anchor) else {
                return self.hold(d.current(), "missing_anchor").await;
            };
            if anchor != expected_anchor(&d.row.message, &receipt.remote_id)? {
                return self.hold(d.current(), "receipt_conflict").await;
            }
            let linked = self.correlation.bind(anchor, target).await;
            if linked.is_err() {
                inc(&METRICS.link_failed_total);
            }
            match linked {
                Ok(()) => {}
                Err(ResolveError::Conflict) => {
                    return self.hold(d.current(), "anchor_conflict").await;
                }
                Err(e) => {
                    tracing::error!(message_id=%d.row.message.message_id,"receipt stored, correlation repair required");
                    return Err(e.into());
                }
            }
            self.ledger.advance(a, Transition::Linked).await?;
        }
        self.correlation.track_message(d.current(), false).await?;
        self.outbox
            .mark_delivered(d.current())
            .await
            .map_err(|_| DispatchError::Queue)?;
        Ok(Step::Delivered)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retry_budget_includes_initial_send_and_honors_rate_limit() {
        let waits: Vec<_> = (1..=4)
            .map(|n| backoff(n, Duration::ZERO).map(|d| d.as_secs()))
            .collect();
        assert_eq!(waits, [Some(10), Some(30), Some(60), None]);
        assert_eq!(
            backoff(1, Duration::from_secs(75)),
            Some(Duration::from_secs(75))
        );
    }
}

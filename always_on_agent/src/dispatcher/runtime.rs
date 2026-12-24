//! 普通领取与只读核对共用并发上限。退出时停止领取，限时等待已领取的工作。
use super::{Channel, DispatchError, Dispatcher, Ledger, RouteCheck, Step};
use crate::{
    async_delivery::outbox::{FeedbackSink, RecoveryQueue},
    correlation::ReplyRegistry,
    metrics::{METRICS, inc},
};
use std::{sync::Arc, time::SystemTime};
use tokio::{
    task::JoinSet,
    time::{Instant, timeout},
};

impl<O: RecoveryQueue, C: ReplyRegistry, L: Ledger, T: Channel, R: RouteCheck>
    Dispatcher<O, C, L, T, R>
{
    pub async fn reconcile_due(&self) -> Result<Step, DispatchError> {
        self.check_instance()?;
        let item = self
            .outbox
            .claim_due_held(
                &self.config.instance.agent_id,
                self.config.reconcile_interval,
            )
            .await
            .map_err(|_| DispatchError::Queue)?;
        match item {
            None => Ok(Step::Idle),
            Some(d) if d.reconcile_only => self.deliver_leased(d).await,
            Some(_) => Err(DispatchError::Queue),
        }
    }

    pub async fn flush_feedback(&self, sink: &impl FeedbackSink) -> Result<usize, DispatchError> {
        self.check_instance()?;
        let rows = self
            .outbox
            .claim_feedback(
                &self.config.instance.agent_id,
                32,
                self.config.reconcile_interval,
            )
            .await
            .map_err(|_| DispatchError::Queue)?;
        let mut count = 0;
        for row in rows {
            if row.agent_id != self.config.instance.agent_id
                || row.tenant_id != self.config.instance.tenant_id
            {
                return Err(DispatchError::Queue);
            }
            if !matches!(
                timeout(self.config.io_timeout, sink.report(&row)).await,
                Ok(Ok(()))
            ) {
                inc(&METRICS.feedback_error_total);
                tracing::warn!(message_id=%row.message_id,"timer feedback pending");
                continue;
            }
            if !matches!(
                timeout(self.config.io_timeout, self.outbox.confirm_feedback(&row)).await,
                Ok(Ok(()))
            ) {
                inc(&METRICS.feedback_error_total);
                tracing::warn!(message_id=%row.message_id,"feedback confirmation pending");
                continue;
            }
            inc(&METRICS.feedback_total);
            count += 1;
        }
        Ok(count)
    }
}

impl<O, C, L, T, R> Dispatcher<O, C, L, T, R>
where
    O: RecoveryQueue + 'static,
    C: ReplyRegistry + 'static,
    L: Ledger + 'static,
    T: Channel + 'static,
    R: RouteCheck + 'static,
{
    pub async fn run(self: Arc<Self>, stop: impl Future<Output = ()>) {
        if self.check_instance().is_err() {
            tracing::error!("dispatcher partition mismatch");
            return;
        }
        tokio::pin!(stop);
        let cfg = &self.config;
        let mut tasks = JoinSet::new();
        let (closing, closed) = tokio::sync::watch::channel(false);
        let mut delay = cfg.poll_min;
        let mut next = Instant::now();
        let mut recovery = Instant::now();
        let mut last_was_recovery = false;
        loop {
            tokio::select! {
                biased;
                _=&mut stop=>break,
                Some(result)=tasks.join_next(), if !tasks.is_empty()=>{
                    if !matches!(result,Ok(Ok(_))){tracing::error!("dispatch task failed")}
                    next=Instant::now();
                }
                _=tokio::time::sleep_until(next.min(recovery)), if tasks.len()<cfg.concurrency=>{
                    let now=Instant::now();
                    let check=recovery<=now && (!last_was_recovery || next>now);
                    last_was_recovery=check;
                    let claim=async{
                        if check{
                            self.outbox.claim_due_held(&cfg.instance.agent_id,cfg.reconcile_interval).await
                        }else{
                            self.outbox.claim_next(&cfg.instance.agent_id).await
                        }
                    };
                    let item=tokio::select!{
                        biased;
                        _=&mut stop=>break,
                        record=timeout(cfg.io_timeout,claim)=>record
                    };
                    match item{
                        Ok(Ok(Some(d))) if !check || d.reconcile_only=>{
                            let owner=self.clone();
                            let mut closed=closed.clone();
                            tasks.spawn(async move{owner.deliver_until(d,async{let _=closed.changed().await;}).await});
                            if !check {delay=cfg.poll_min;next=Instant::now()}
                            continue
                        }
                        Ok(Ok(None))=>{},
                        _=>{inc(&METRICS.dispatch_error_total);tracing::error!(check,"queue claim failed or timed out")}
                    }
                    if check{recovery=Instant::now()+cfg.reconcile_interval;continue}
                    let jitter=SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap_or_default().subsec_nanos()%201;
                    let wait=delay.mul_f64(0.9+jitter as f64/1000.).clamp(cfg.poll_min,cfg.poll_max);
                    next=Instant::now()+wait;
                    delay=delay.saturating_mul(2).min(cfg.poll_max);
                }
            }
        }
        // 在强制终止前给已收到远端回执的任务留出备份时间，整个退出仍受 drain_timeout 限制。
        let reserve = (cfg.drain_timeout / 3).min(cfg.io_timeout);
        if timeout(cfg.drain_timeout - reserve, async {
            while tasks.join_next().await.is_some() {}
        })
        .await
        .is_ok()
        {
            return;
        }
        let _ = closing.send(true);
        if timeout(reserve, async {
            while tasks.join_next().await.is_some() {}
        })
        .await
        .is_err()
        {
            tracing::warn!(
                remaining = tasks.len(),
                "drain deadline exceeded, recover unfinished work by lease"
            );
            tasks.abort_all();
        }
    }
}

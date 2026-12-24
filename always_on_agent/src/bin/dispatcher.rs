//! 仅装配本地模拟依赖。禁止将 Mock 身份或渠道用于真实服务。
use always_on_agent::{
    async_delivery::outbox::RecoveryQueue,
    correlation::Bindings,
    dispatcher::{DispatchConfig, Dispatcher, LedgerStore},
    metrics::METRICS,
    mock::{MockColink, MockFeedback, Queues, millis, number, settings},
    shutdown_signal,
};
use std::sync::Arc;

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    always_on_agent::async_delivery::team::check_configuration()?;
    let (routes, bucket) = settings()?;
    let instance = routes.instance.clone();
    let mut config = DispatchConfig::new(instance.clone());
    config.concurrency = number("AOA_CONCURRENCY", 4, 128)?;
    config.poll_min = millis("AOA_POLL_MIN_MS", 1000)?;
    config.poll_max = millis("AOA_POLL_MAX_MS", 5000)?;
    config.io_timeout = millis("AOA_IO_TIMEOUT_MS", 10000)?;
    config.channel_timeout = millis("AOA_CHANNEL_TIMEOUT_MS", 10000)?;
    config.renew_every = millis("AOA_RENEW_MS", 5000)?;
    config.attempt_timeout = millis("AOA_ATTEMPT_TIMEOUT_MS", 60000)?;
    config.drain_timeout = millis("AOA_DRAIN_MS", 15000)?;
    config.reconcile_interval = millis("AOA_RECONCILE_MS", 30000)?;
    let mut outbox = Queues::new(bucket.clone(), instance.clone());
    outbox.lease = millis("AOA_LEASE_MS", 30000)?;
    config.validate(outbox.lease)?;
    let feedback = MockFeedback(bucket.clone());
    let dispatcher = Arc::new(Dispatcher {
        config,
        outbox,
        ledger: LedgerStore {
            bucket: bucket.clone(),
            instance,
        },
        correlation: Bindings(bucket.clone()),
        channel: MockColink(bucket),
        routes,
    });
    let args: Vec<_> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [cmd] if cmd == "--attention" => {
            let mut cursor = 0;
            loop {
                let rows = dispatcher
                    .outbox
                    .attention(&dispatcher.config.instance.agent_id, cursor, 100)
                    .await?;
                if rows.is_empty() {
                    break;
                }
                for row in rows {
                    cursor = row.cursor;
                    println!("{}", serde_json::to_string(&row)?)
                }
            }
            return Ok(());
        }
        [cmd, id] if cmd == "--reconcile" && always_on_agent::delivery::valid_id(id) => {
            let step = dispatcher.reconcile_held(id).await?;
            tracing::info!(message_id=%id,?step,"operator requested read-only channel check");
            return Ok(());
        }
        [] => {}
        _ => return Err("usage: dispatcher [--attention | --reconcile MESSAGE_ID]".into()),
    }
    tracing::info!("local mock Colink enabled");
    let maintenance = async {
        loop {
            if !matches!(
                tokio::time::timeout(
                    dispatcher.config.attempt_timeout,
                    dispatcher.flush_feedback(&feedback)
                )
                .await,
                Ok(Ok(_))
            ) {
                tracing::warn!("feedback will be retried")
            }
            tracing::info!(metrics=%METRICS.render(),"dispatcher counters");
            tokio::time::sleep(dispatcher.config.reconcile_interval).await;
        }
    };
    tokio::select! {
        _=dispatcher.clone().run(shutdown_signal())=>{},
        _=maintenance=>{},
    }
    Ok(())
}

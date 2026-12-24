//! 入站与执行常驻沙箱的入口，负责装配 API Handler 和 Worker。

use always_on_agent::{
    api_handler::{Handler, HandlerDependencies, ServerConfig, WorkerSignal, router},
    correlation::Bindings,
    mock::{Queues, millis, number, run_worker_until, settings},
    shutdown_signal,
};
use std::{sync::atomic::Ordering, time::Duration};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt().init();
    always_on_agent::async_delivery::team::check_configuration()?;
    let (auth, bucket) = settings()?;
    let instance = auth.instance.clone();
    let mut inbox = Queues::new(bucket.clone(), instance.clone());
    inbox.lease = millis("AOA_LEASE_MS", 30000)?;
    let drain = millis("AOA_DRAIN_MS", 15000)?;
    let config = ServerConfig {
        upload_timeout: millis("AOA_UPLOAD_TIMEOUT_MS", 5000)?,
        max_bytes: number("AOA_MAX_BYTES", 256 * 1024, 16 * 1024 * 1024)?,
        concurrent: number("AOA_HANDLER_CONCURRENCY", 32, 1024)?,
        timeout: Duration::from_millis(number("AOA_HANDLER_TIMEOUT_MS", 3000, 60000)? as u64),
        ..Default::default()
    };
    let port = number("AOA_PORT", 8080, u16::MAX as usize)? as u16;
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
    let ready = config.ready.clone();
    ready.store(inbox.ready().await, Ordering::Release);
    let probe = tokio::spawn({
        let queue = inbox.clone();
        let ready = ready.clone();
        async move {
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                ready.store(queue.ready().await, Ordering::Release);
            }
        }
    });
    let wake = WorkerSignal::default();
    let (stop, stop_worker) = tokio::sync::oneshot::channel();
    let mut worker = tokio::spawn(run_worker_until(inbox.clone(), wake.clone(), async {
        let _ = stop_worker.await;
    }));
    let handler = Handler {
        instance,
        deps: HandlerDependencies {
            inbox,
            correlation: Bindings(bucket),
            wake,
        },
    };
    tracing::info!(addr=%listener.local_addr()?,"local mock identity and worker enabled");
    let (close, closed) = tokio::sync::oneshot::channel();
    let mut server = tokio::spawn(async move {
        axum::serve(listener, router(handler, auth, config))
            .with_graceful_shutdown(async {
                let _ = closed.await;
            })
            .await
    });
    let result = tokio::select! {
        r=&mut server=>Some(r),
        _=shutdown_signal()=>None,
    };
    probe.abort();
    let _ = probe.await;
    ready.store(false, Ordering::Release);
    let _ = close.send(());
    let _ = stop.send(());
    match tokio::time::timeout(drain, async {
        let status = match result {
            Some(r) => r,
            None => (&mut server).await,
        };
        (&mut worker).await?;
        status??;
        Ok::<_, Box<dyn std::error::Error>>(())
    })
    .await
    {
        Ok(r) => r?,
        Err(_) => {
            tracing::warn!("runtime drain expired, pending work remains in Inbox");
            worker.abort();
            server.abort();
        }
    }
    Ok(())
}

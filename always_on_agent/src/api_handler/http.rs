use super::{ApiHandler, Caller, IngressError, Request};
use crate::async_delivery::inbox::{AdmissionError, EnqueueResult};
use crate::metrics::{self, METRICS, inc};
use axum::{
    Json, Router,
    body::{Body, to_bytes},
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::json;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;

pub trait Authenticator: Send + Sync + 'static {
    /// 认证实现负责验签、时效和来源身份，返回与请求体绑定的可信声明。
    fn verify(
        &self,
        headers: &HeaderMap,
        body: &[u8],
    ) -> impl Future<Output = Result<Caller, IngressError>> + Send;
}

pub struct ServerConfig {
    pub max_bytes: usize,
    pub concurrent: usize,
    pub timeout: Duration,
    pub upload_timeout: Duration,
    /// 可选、非阻塞的耗时采样出口，不携带请求体或业务标识。
    pub samples: Option<tokio::sync::mpsc::Sender<Duration>>,
    pub ready: Arc<AtomicBool>,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            max_bytes: 256 * 1024,
            concurrent: 32,
            timeout: Duration::from_secs(3),
            upload_timeout: Duration::from_secs(5),
            samples: None,
            ready: Arc::new(AtomicBool::new(true)),
        }
    }
}

struct Service<H, A> {
    handler: H,
    auth: A,
    active: Semaphore,
    config: ServerConfig,
}

impl IngressError {
    pub fn status(&self) -> StatusCode {
        use IngressError::*;
        match self {
            TooLarge => StatusCode::PAYLOAD_TOO_LARGE,
            Invalid | UnexpectedSession => StatusCode::BAD_REQUEST,
            Unauthenticated => StatusCode::UNAUTHORIZED,
            Forbidden | Write(AdmissionError::Expired | AdmissionError::Forbidden) => {
                StatusCode::FORBIDDEN
            }
            SessionConflict
            | AnchorConflict
            | Write(
                AdmissionError::Conflict
                | AdmissionError::DecisionConflict
                | AdmissionError::SessionConflict,
            ) => StatusCode::CONFLICT,
            Overloaded => StatusCode::TOO_MANY_REQUESTS,
            Unavailable
            | UploadTimeout
            | CommitUnknown
            | AnchorPending
            | Write(AdmissionError::Unavailable) => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
    fn response(&self, id: &str, trace: &str) -> Response {
        let retryable = matches!(
            self.status(),
            StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
        );
        (
            self.status(),
            Json(json!({
                "event_id": id, "code": self.to_string(), "trace_id": trace, "retryable": retryable
            })),
        )
            .into_response()
    }
}

static NEXT: AtomicU64 = AtomicU64::new(1);

fn reject(e: IngressError, trace: &str) -> Response {
    inc(&METRICS.rejected_total);
    if matches!(e, IngressError::Overloaded) {
        inc(&METRICS.overloaded_total)
    }
    tracing::warn!(trace_id=%trace,status=e.status().as_u16(),reason=%e,"request rejected before admission");
    e.response("", trace)
}

async fn receive<H, A>(
    State(s): State<Arc<Service<H, A>>>,
    headers: HeaderMap,
    body: Body,
) -> Response
where
    H: ApiHandler<Request = (Caller, Request), Error = IngressError> + Send + Sync + 'static,
    A: Authenticator,
{
    let mut trace = format!(
        "ingress-{}-{}-{}",
        std::process::id(),
        chrono::Utc::now().timestamp_micros(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let ready = || s.config.ready.load(Ordering::Acquire);
    if !ready() {
        return reject(IngressError::Unavailable, &trace);
    }
    let Ok(_permit) = s.active.try_acquire() else {
        return reject(IngressError::Overloaded, &trace);
    };
    if headers
        .get("content-length")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
        .is_some_and(|n| n > s.config.max_bytes)
    {
        return reject(IngressError::TooLarge, &trace);
    }
    let body =
        match tokio::time::timeout(s.config.upload_timeout, to_bytes(body, s.config.max_bytes))
            .await
        {
            Ok(Ok(b)) => b,
            Ok(Err(_)) => return reject(IngressError::TooLarge, &trace),
            Err(_) => {
                inc(&METRICS.upload_timeout_total);
                return reject(IngressError::UploadTimeout, &trace);
            }
        };
    let start = Instant::now();
    if !ready() {
        return reject(IngressError::Unavailable, &trace);
    }
    let mut id = String::new();
    let mut approval = false;
    let mut kind = metrics::AckKind::Other;
    let mut admitted = false;
    let result = tokio::time::timeout(s.config.timeout, async {
        let caller = s.auth.verify(&headers, &body).await?;
        if headers.get_all("content-type").iter().count() != 1
            || headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.split(';').next())
                .is_none_or(|v| !v.trim().eq_ignore_ascii_case("application/json"))
        {
            return Err(IngressError::Invalid);
        }
        let mut req: Request = crate::json::decode(&body).map_err(|_| IngressError::Invalid)?;
        if crate::delivery::valid_id(&req.trace_id) {
            trace = req.trace_id.clone()
        } else {
            req.trace_id = trace.clone()
        }
        if crate::delivery::valid_id(&req.event_id) {
            id = req.event_id.clone()
        }
        approval = req.event_type == "approval_reply";
        kind = metrics::AckKind::from_event(&req.event_type);
        admitted = true;
        s.handler.handle((caller, req)).await
    })
    .await
    .unwrap_or({
        Err(if admitted {
            IngressError::CommitUnknown
        } else {
            IngressError::Unavailable
        })
    });
    let duplicate = matches!(result, Ok(EnqueueResult::Duplicate));
    let response = match &result {
        Ok(_) => {
            if duplicate {
                inc(&METRICS.duplicate_total)
            } else {
                inc(&METRICS.accepted_total)
            }
            if approval && !duplicate {
                inc(&METRICS.approval_accepted_total)
            }
            (
                StatusCode::ACCEPTED,
                Json(json!({"event_id":id,"status":"accepted","duplicate":duplicate})),
            )
                .into_response()
        }
        Err(e) => {
            inc(&METRICS.rejected_total);
            if approval {
                inc(&METRICS.approval_rejected_total)
            }
            e.response(&id, &trace)
        }
    };
    let elapsed = start.elapsed();
    metrics::ack(elapsed, kind);
    if let Some(tx) = &s.config.samples {
        let _ = tx.try_send(elapsed);
    }
    tracing::info!(trace_id=%trace,event_id=%id,approval,duplicate,outcome=?result,status=response.status().as_u16(),elapsed_us=elapsed.as_micros() as u64,"admission");
    response
}

pub fn router<H, A>(handler: H, auth: A, config: ServerConfig) -> Router
where
    H: ApiHandler<Request = (Caller, Request), Error = IngressError> + Send + Sync + 'static,
    A: Authenticator,
{
    let ready = config.ready.clone();
    let s = Arc::new(Service {
        handler,
        auth,
        active: Semaphore::new(config.concurrent),
        config,
    });
    Router::new()
        .route("/invocations", post(receive::<H, A>))
        .route("/health", get(|| async { StatusCode::OK }))
        .route(
            "/ready",
            get(move || async move {
                if ready.load(Ordering::Acquire) {
                    StatusCode::OK
                } else {
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }),
        )
        .route("/metrics", get(|| async { METRICS.render() }))
        .with_state(s)
}

//! 进程内低基数指标。标签均由代码固定，禁止使用业务 ID 或正文。
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

macro_rules! counters {
    ($($field:ident),+ $(,)?)=>{
        pub struct Metrics {$(pub(crate) $field:AtomicU64),+}
        pub static METRICS:Metrics=Metrics{$($field:AtomicU64::new(0)),+};
        impl Metrics{
            pub fn render(&self)->String{
                let mut out=String::new();
                $(out.push_str(&format!("aoa_{} {}\n",stringify!($field),self.$field.load(Relaxed)));)+
                for (name,buckets) in ACK_KINDS.iter().zip(HISTOGRAM.iter()) {
                    for (le, n) in BOUNDS.iter().zip(buckets) {
                        let bound=if *le==u64::MAX {"+Inf".to_string()} else {le.to_string()};
                        out.push_str(&format!("aoa_ack_microseconds_by_event_bucket{{event=\"{name}\",le=\"{bound}\"}} {}\n",n.load(Relaxed)));
                    }
                }
                out
            }
        }
    }
}
counters! {
    accepted_total,duplicate_total,rejected_total,overloaded_total,upload_timeout_total,
    ack_microseconds_count,ack_microseconds_sum,ack_over_200ms_total,approval_accepted_total,approval_rejected_total,wake_failed_total,
    claim_total,queue_age_ms_sum,queue_age_ms_max,delivered_total,dead_total,retry_total,held_total,unknown_total,
    precheck_deferred_total,channel_requests_total,lookup_total,link_failed_total,dispatch_error_total,
    feedback_total,feedback_error_total,review_delivered_total,review_retry_total,review_dead_total,review_rejected_total,
}

pub(crate) fn inc(counter: &AtomicU64) {
    counter.fetch_add(1, Relaxed);
}
const ACK_KINDS: [&str; 6] = [
    "mention",
    "user_message",
    "approval_reply",
    "schedule_fire",
    "followup_fire",
    "other",
];
const BOUNDS: [u64; 12] = [
    1000,
    5000,
    10000,
    25000,
    50000,
    75000,
    100000,
    150000,
    200000,
    500000,
    1000000,
    u64::MAX,
];
static HISTOGRAM: [[AtomicU64; BOUNDS.len()]; ACK_KINDS.len()] =
    [const { [const { AtomicU64::new(0) }; BOUNDS.len()] }; ACK_KINDS.len()];
pub(crate) enum AckKind {
    Other,
    Event(usize),
}
impl AckKind {
    pub(crate) fn from_event(name: &str) -> Self {
        ACK_KINDS
            .iter()
            .position(|v| *v == name)
            .map_or(Self::Other, Self::Event)
    }
}

pub(crate) fn ack(elapsed: std::time::Duration, kind: AckKind) {
    let i = match kind {
        AckKind::Other => ACK_KINDS.len() - 1,
        AckKind::Event(i) => i,
    };
    for (le, count) in BOUNDS.iter().zip(&HISTOGRAM[i]) {
        if elapsed.as_micros() <= *le as u128 {
            inc(count)
        }
    }
    inc(&METRICS.ack_microseconds_count);
    METRICS
        .ack_microseconds_sum
        .fetch_add(elapsed.as_micros() as u64, Relaxed);
    if elapsed > std::time::Duration::from_millis(200) {
        inc(&METRICS.ack_over_200ms_total);
    }
}
pub(crate) fn claim(age: u64) {
    inc(&METRICS.claim_total);
    METRICS.queue_age_ms_sum.fetch_add(age, Relaxed);
    METRICS.queue_age_ms_max.fetch_max(age, Relaxed);
}

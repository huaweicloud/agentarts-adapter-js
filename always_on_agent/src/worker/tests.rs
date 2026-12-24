use super::invocations::{Invocation, InvokeAgent};
use super::{INVALID_CLAIM_BATCH, INVALID_PAYLOAD_TEXT, RunResult, TASK_SESSION_ID, Worker};
use crate::async_test;
use crate::inbox::{Event, EventKind, InboxParams, InboxWriter, PgInbox};
use crate::lakebase::fake::FakeDb;
use std::future::{Future, ready};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

struct FakeAgent {
    failure: Option<String>,
    seen: Arc<Mutex<Vec<Invocation>>>,
}

impl FakeAgent {
    fn new(failure: Option<&str>) -> (Self, Arc<Mutex<Vec<Invocation>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        (
            Self {
                failure: failure.map(str::to_owned),
                seen: Arc::clone(&seen),
            },
            seen,
        )
    }
}

impl InvokeAgent for FakeAgent {
    type Error = String;

    fn invoke(
        &self,
        invocation: &Invocation,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send {
        self.seen.lock().unwrap().push(invocation.clone());
        let result = match &self.failure {
            Some(reason) => Err(reason.clone()),
            None => Ok(()),
        };
        ready(result)
    }
}

fn im_metadata() -> Vec<u8> {
    br#"{"provider":"im","channel_id":"c-1","bot_id":"b-1","conversation_id":"g-1","sender_id":"u-1"}"#
        .to_vec()
}

fn user_event(event_id: &str, session_id: &str, text: &str) -> Event {
    Event {
        agent_id: "agent-1".into(),
        event_id: event_id.into(),
        kind: EventKind::UserMessage {
            session_id: session_id.into(),
        },
        source_type: "im".into(),
        source_metadata: im_metadata(),
        created_at: SystemTime::UNIX_EPOCH,
        payload: format!("{{\"text\":\"{text}\"}}").into_bytes(),
    }
}

fn fire_event(event_id: &str, text: &str) -> Event {
    Event {
        agent_id: "agent-1".into(),
        event_id: event_id.into(),
        kind: EventKind::ScheduleFire,
        source_type: "timer".into(),
        source_metadata: b"{}".to_vec(),
        created_at: SystemTime::UNIX_EPOCH,
        payload: format!("{{\"text\":\"{text}\"}}").into_bytes(),
    }
}

fn single_inbox(db: &FakeDb) -> PgInbox<FakeDb> {
    PgInbox::new(db.clone(), "tenant-a", "worker-1").with_params(InboxParams {
        claim_batch_limit: 1,
        merge_limit: 1,
        ..InboxParams::default()
    })
}

async_test!(idle_when_no_event_is_available, {
    let db = FakeDb::new();
    let (agent, seen) = FakeAgent::new(None);
    let worker = Worker::new(db.clone(), single_inbox(&db), agent);

    let result = worker.run_once("agent-1").await.unwrap();

    assert_eq!(result, RunResult::Idle);
    assert!(seen.lock().unwrap().is_empty());
});

async_test!(successful_invocation_completes_the_event, {
    let db = FakeDb::new();
    let inbox = single_inbox(&db);
    inbox
        .enqueue(user_event("im-1", "session-1", "hello"))
        .await
        .unwrap();
    let event_id = db.snapshot().inbox[0].event_id;
    let (agent, seen) = FakeAgent::new(None);
    let worker = Worker::new(db.clone(), inbox, agent);

    let result = worker.run_once("agent-1").await.unwrap();

    assert_eq!(result, RunResult::Done);
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1);
        assert_eq!(
            seen[0],
            Invocation {
                event_id: event_id.to_string(),
                session_id: "session-1".into(),
                prompt: "hello".into(),
            }
        );
    }
    let snapshot = db.snapshot();
    assert_eq!(snapshot.inbox[0].status, "done");
    assert_eq!(snapshot.inbox[0].attempts, 1);
    assert!(snapshot.inbox[0].processed_at.is_some());
});

async_test!(task_events_use_the_placeholder_session_id, {
    let db = FakeDb::new();
    let inbox = single_inbox(&db);
    inbox.enqueue(fire_event("fire-1", "tick")).await.unwrap();
    let event_id = db.snapshot().inbox[0].event_id;
    let (agent, seen) = FakeAgent::new(None);
    let worker = Worker::new(db.clone(), inbox, agent);

    let result = worker.run_once("agent-1").await.unwrap();

    assert_eq!(result, RunResult::Done);
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].event_id, event_id.to_string());
    assert_eq!(seen[0].session_id, TASK_SESSION_ID);
    assert_eq!(seen[0].prompt, "tick");
});

async_test!(failed_invocation_marks_the_event_failed, {
    let db = FakeDb::new();
    let inbox = single_inbox(&db);
    inbox
        .enqueue(user_event("im-2", "session-1", "hello"))
        .await
        .unwrap();
    let (agent, seen) = FakeAgent::new(Some("upstream failed"));
    let worker = Worker::new(db.clone(), inbox, agent);

    let result = worker.run_once("agent-1").await.unwrap();

    assert_eq!(result, RunResult::Failed);
    assert_eq!(seen.lock().unwrap().len(), 1);
    let snapshot = db.snapshot();
    assert_eq!(snapshot.inbox[0].status, "failed");
    assert_eq!(snapshot.inbox[0].attempts, 1);
    assert_eq!(
        snapshot.inbox[0].last_error.as_deref(),
        Some("upstream failed")
    );
    assert!(snapshot.inbox[0].processed_at.is_some());
});

async_test!(payload_without_text_is_failed_before_invocation, {
    let db = FakeDb::new();
    let inbox = single_inbox(&db);
    let mut event = user_event("im-3", "session-1", "ignored");
    event.payload = b"{}".to_vec();
    inbox.enqueue(event).await.unwrap();
    let (agent, seen) = FakeAgent::new(None);
    let worker = Worker::new(db.clone(), inbox, agent);

    let result = worker.run_once("agent-1").await.unwrap();

    assert_eq!(result, RunResult::Failed);
    assert!(seen.lock().unwrap().is_empty());
    let snapshot = db.snapshot();
    assert_eq!(snapshot.inbox[0].status, "failed");
    assert_eq!(
        snapshot.inbox[0].last_error.as_deref(),
        Some(INVALID_PAYLOAD_TEXT)
    );
});

async_test!(a_merged_claim_is_rejected_without_invoking, {
    let db = FakeDb::new();
    let inbox = PgInbox::new(db.clone(), "tenant-a", "worker-1");
    inbox
        .enqueue(user_event("im-4", "session-1", "one"))
        .await
        .unwrap();
    inbox
        .enqueue(user_event("im-5", "session-1", "two"))
        .await
        .unwrap();
    let (agent, seen) = FakeAgent::new(None);
    let worker = Worker::new(db.clone(), inbox, agent);

    let result = worker.run_once("agent-1").await.unwrap();

    assert_eq!(result, RunResult::Failed);
    assert!(seen.lock().unwrap().is_empty());
    let snapshot = db.snapshot();
    assert_eq!(snapshot.inbox.len(), 2);
    for row in &snapshot.inbox {
        assert_eq!(row.status, "failed");
        assert_eq!(row.last_error.as_deref(), Some(INVALID_CLAIM_BATCH));
    }
});

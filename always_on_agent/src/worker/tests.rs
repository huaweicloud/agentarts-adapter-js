use super::invocations::InvokeAgent;
use super::{InboxTasks, RunResult, Worker};
use crate::inbox::{Event, EventKind};
use std::future::{Future, ready};
use std::pin::pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll, Waker};
use std::time::SystemTime;

#[derive(Default)]
struct InboxState {
    claimed_for: Mutex<Vec<String>>,
    completed: Mutex<Vec<String>>,
    failed: Mutex<Vec<(String, String)>>,
}

struct FakeInbox {
    next: Mutex<Option<Event>>,
    state: Arc<InboxState>,
}

impl FakeInbox {
    fn new(next: Option<Event>) -> (Self, Arc<InboxState>) {
        let state = Arc::new(InboxState::default());
        (
            Self {
                next: Mutex::new(next),
                state: Arc::clone(&state),
            },
            state,
        )
    }
}

impl InboxTasks for FakeInbox {
    type Error = String;

    fn claim(
        &self,
        agent_id: &str,
    ) -> impl Future<Output = Result<Option<Event>, Self::Error>> + Send {
        self.state
            .claimed_for
            .lock()
            .unwrap()
            .push(agent_id.to_owned());
        let next = self.next.lock().unwrap().take();
        ready(Ok(next))
    }

    fn complete(&self, event: &Event) -> impl Future<Output = Result<(), Self::Error>> + Send {
        self.state
            .completed
            .lock()
            .unwrap()
            .push(event.event_id.clone());
        ready(Ok(()))
    }

    fn fail(
        &self,
        event: &Event,
        reason: &str,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send {
        self.state
            .failed
            .lock()
            .unwrap()
            .push((event.event_id.clone(), reason.to_owned()));
        ready(Ok(()))
    }
}

#[derive(Default)]
struct AgentState {
    seen: Mutex<Vec<String>>,
}

struct FakeAgent {
    failure: Option<String>,
    state: Arc<AgentState>,
}

impl FakeAgent {
    fn new(failure: Option<&str>) -> (Self, Arc<AgentState>) {
        let state = Arc::new(AgentState::default());
        (
            Self {
                failure: failure.map(str::to_owned),
                state: Arc::clone(&state),
            },
            state,
        )
    }
}

impl InvokeAgent for FakeAgent {
    type Error = String;

    fn invoke(&self, event: &Event) -> impl Future<Output = Result<(), Self::Error>> + Send {
        self.state.seen.lock().unwrap().push(event.event_id.clone());
        let result = match &self.failure {
            Some(reason) => Err(reason.clone()),
            None => Ok(()),
        };
        ready(result)
    }
}

fn event(event_id: &str, kind: EventKind) -> Event {
    Event {
        agent_id: "agent-1".into(),
        event_id: event_id.into(),
        kind,
        source_type: "im".into(),
        source_metadata: b"{}".to_vec(),
        created_at: SystemTime::UNIX_EPOCH,
        payload: br#"{"text":"hello"}"#.to_vec(),
    }
}

fn session_event(event_id: &str, session_id: &str) -> Event {
    event(
        event_id,
        EventKind::UserMessage {
            session_id: session_id.into(),
        },
    )
}

fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = pin!(future);
    let waker = Waker::noop();
    let mut context = Context::from_waker(waker);
    match future.as_mut().poll(&mut context) {
        Poll::Ready(output) => output,
        Poll::Pending => panic!("worker future did not complete on first poll"),
    }
}

#[test]
fn idle_when_no_event_is_available() {
    let (inbox, inbox_state) = FakeInbox::new(None);
    let (agent, agent_state) = FakeAgent::new(None);
    let worker = Worker::new(inbox, agent);

    let result = block_on(worker.run_once("agent-1"));

    assert_eq!(result.unwrap(), RunResult::Idle);
    assert_eq!(
        *inbox_state.claimed_for.lock().unwrap(),
        vec!["agent-1".to_owned()]
    );
    assert!(agent_state.seen.lock().unwrap().is_empty());
    assert!(inbox_state.completed.lock().unwrap().is_empty());
    assert!(inbox_state.failed.lock().unwrap().is_empty());
}

#[test]
fn successful_invocation_completes_the_event() {
    let (inbox, inbox_state) = FakeInbox::new(Some(session_event("event-1", "session-1")));
    let (agent, agent_state) = FakeAgent::new(None);
    let worker = Worker::new(inbox, agent);

    let result = block_on(worker.run_once("agent-1"));

    assert_eq!(result.unwrap(), RunResult::Done);
    assert_eq!(
        *agent_state.seen.lock().unwrap(),
        vec!["event-1".to_owned()]
    );
    assert_eq!(
        *inbox_state.completed.lock().unwrap(),
        vec!["event-1".to_owned()]
    );
    assert!(inbox_state.failed.lock().unwrap().is_empty());
}

#[test]
fn failed_invocation_marks_the_event_failed() {
    let (inbox, inbox_state) = FakeInbox::new(Some(session_event("event-2", "session-2")));
    let (agent, agent_state) = FakeAgent::new(Some("upstream failed"));
    let worker = Worker::new(inbox, agent);

    let result = block_on(worker.run_once("agent-1"));

    assert_eq!(result.unwrap(), RunResult::Failed);
    assert_eq!(
        *agent_state.seen.lock().unwrap(),
        vec!["event-2".to_owned()]
    );
    assert!(inbox_state.completed.lock().unwrap().is_empty());
    assert_eq!(
        *inbox_state.failed.lock().unwrap(),
        vec![("event-2".to_owned(), "upstream failed".to_owned())]
    );
}

#[test]
fn missing_session_id_is_failed_before_invocation() {
    let (inbox, inbox_state) = FakeInbox::new(Some(event("event-3", EventKind::Trigger)));
    let (agent, agent_state) = FakeAgent::new(None);
    let worker = Worker::new(inbox, agent);

    let result = block_on(worker.run_once("agent-1"));

    assert_eq!(result.unwrap(), RunResult::Failed);
    assert!(agent_state.seen.lock().unwrap().is_empty());
    assert!(inbox_state.completed.lock().unwrap().is_empty());
    assert_eq!(
        *inbox_state.failed.lock().unwrap(),
        vec![("event-3".to_owned(), "missing session_id".to_owned())]
    );
}

#[test]
fn blank_session_id_is_failed_before_invocation() {
    let (inbox, inbox_state) = FakeInbox::new(Some(session_event("event-4", "   ")));
    let (agent, agent_state) = FakeAgent::new(None);
    let worker = Worker::new(inbox, agent);

    let result = block_on(worker.run_once("agent-1"));

    assert_eq!(result.unwrap(), RunResult::Failed);
    assert!(agent_state.seen.lock().unwrap().is_empty());
    assert_eq!(
        *inbox_state.failed.lock().unwrap(),
        vec![("event-4".to_owned(), "missing session_id".to_owned())]
    );
}

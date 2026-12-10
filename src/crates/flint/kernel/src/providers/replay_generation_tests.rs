use super::*;
use std::sync::Mutex;

#[derive(Default)]
struct Sink {
    receipts: Mutex<Vec<(u64, u64, String)>>,
    accepted: Mutex<Vec<StreamEvent>>,
    sealed: bool,
}

impl StreamPreviewSink for Sink {
    fn preview(&self, id: StreamPreviewId<'_>, event: StreamPreviewEvent<'_>) -> bool {
        let tag = match event {
            StreamPreviewEvent::TextDelta(s) => s.into(),
            e => format!("{e:?}"),
        };
        self.receipts
            .lock()
            .unwrap()
            .push((id.attempt, id.generation, tag));
        !(self.sealed && event == StreamPreviewEvent::Discard)
    }
}

impl EventSinkPort for Sink {
    fn emit(&self, event: KernelEvent) {
        if let KernelEvent::Stream(ev) = event {
            self.accepted.lock().unwrap().push(ev);
        }
    }
}

#[test]
fn conflicting_terminal_snapshot_replaces_without_counting_an_extra_attempt() {
    let s = Sink::default();
    let mut r = StreamReplay::new(&s, "s", Some(("t", 4)), false, Some(&s));
    r.rewind().unwrap();
    r.next(StreamEvent::TextDelta("temporary".into())).unwrap();
    r.next(StreamEvent::Completed).unwrap();
    assert!(s.accepted.lock().unwrap().is_empty());
    r.accept(|| "final".into()).unwrap();
    assert_eq!(
        *s.receipts.lock().unwrap(),
        [
            (1, 1, "Begin".into()),
            (1, 1, "temporary".into()),
            (1, 1, "Discard".into()),
            (1, 2, "Begin".into()),
            (1, 2, "final".into()),
            (1, 2, "Accepted".into()),
        ]
    );
    assert_eq!(
        *s.accepted.lock().unwrap(),
        [
            StreamEvent::TextDelta("final".into()),
            StreamEvent::Completed
        ]
    );
}

#[test]
fn cancellation_drop_or_refused_discard_never_publish_partial_rounds() {
    for sealed in [true, false] {
        let s = Sink {
            sealed,
            ..Default::default()
        };
        let mut r = StreamReplay::new(&s, "s", Some(("t", 1)), true, Some(&s));
        r.rewind().unwrap();
        r.next(StreamEvent::TextDelta("partial".into())).unwrap();
        if sealed {
            assert_eq!(r.discard_attempt(), Err(ReplayError::RollbackRefused));
            assert!(r.rewind().is_err());
        }
        drop(r);
        assert_eq!(
            *s.receipts.lock().unwrap(),
            [
                (1, 1, "Begin".into()),
                (1, 1, "partial".into()),
                (1, 1, "Discard".into())
            ]
        );
        assert!(s.accepted.lock().unwrap().is_empty());
    }
}

#[test]
fn compaction_and_other_maintenance_calls_skip_both_preview_and_commit_streams() {
    let s = Sink::default();
    let mut r = StreamReplay::new(&s, "s", None, true, Some(&s));
    r.rewind().unwrap();
    r.next(StreamEvent::ReasoningDelta("maintenance".into()))
        .unwrap();
    r.next(StreamEvent::Completed).unwrap();
    r.accept(|| panic!("maintenance should not need a visible snapshot"))
        .unwrap();
    assert!(s.receipts.lock().unwrap().is_empty() && s.accepted.lock().unwrap().is_empty());
}

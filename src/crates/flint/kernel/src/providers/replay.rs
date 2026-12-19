use super::StreamEvent;
use crate::ports::{EventSinkPort, KernelEvent, StreamDraftRollback};
use uuid::Uuid;

use crate::engine::{StreamPreviewEvent, StreamPreviewId, StreamPreviewSink};

struct Generations<'a> {
    sink: &'a dyn StreamPreviewSink,
    id: StreamPreviewId<'a>,
    open: bool,
    refused: Option<ReplayError>,
}

impl Generations<'_> {
    fn send(&mut self, event: StreamPreviewEvent<'_>) -> Result<(), ReplayError> {
        if let Some(err) = self.refused {
            return Err(err);
        }
        if !self.sink.preview(self.id, event) {
            self.refused = Some(ReplayError::PreviewRefused);
            return Err(ReplayError::PreviewRefused);
        }
        Ok(())
    }

    fn discard(&mut self) -> Result<(), ReplayError> {
        // Even a refused delta/accept may have an earlier, still-open draft.
        // Close it exactly once, including on Drop; never discard an accepted ID.
        if std::mem::take(&mut self.open)
            && !self.sink.preview(self.id, StreamPreviewEvent::Discard)
        {
            self.refused = Some(ReplayError::RollbackRefused);
        }
        self.refused.map_or(Ok(()), Err)
    }

    fn begin(&mut self, new_attempt: bool) -> Result<(), ReplayError> {
        self.discard()?;
        if new_attempt {
            self.id.attempt += 1;
        }
        self.id.generation += 1;
        self.send(StreamPreviewEvent::Begin)?;
        self.open = true;
        Ok(())
    }

    /// The payload allowlist is exhaustive: a future provider event (e.g. tool
    /// argument deltas) must not silently become a host preview.
    fn next(
        &mut self,
        draft: &mut Vec<StreamEvent>,
        event: StreamEvent,
    ) -> Result<(), ReplayError> {
        self.require_open()?;
        let update = match &event {
            StreamEvent::TextDelta(s) => StreamPreviewEvent::TextDelta(s),
            StreamEvent::ReasoningPartAdded => StreamPreviewEvent::ReasoningPartAdded,
            StreamEvent::ReasoningDelta(s) => StreamPreviewEvent::ReasoningDelta(s),
            StreamEvent::ReasoningPartDone => StreamPreviewEvent::ReasoningPartDone,
            StreamEvent::OutputItemDone => StreamPreviewEvent::OutputItemDone,
            // Waiting heartbeats are transport diagnostics, not reply content:
            // never a host preview and never part of the reconciled draft.
            StreamEvent::Waiting { .. } => return Ok(()),
            // The adapter can still fail/cancel after seeing a terminal frame.
            StreamEvent::Completed => return Ok(()),
        };
        self.send(update)?;
        append_delta(draft, event);
        Ok(())
    }

    fn accept(
        &mut self,
        draft: &mut Vec<StreamEvent>,
        final_text: impl FnOnce() -> String,
    ) -> Result<(), ReplayError> {
        self.require_open()?;
        let text = final_text();
        let suffix = draft
            .iter()
            .try_fold(text.as_str(), |remaining, ev| match ev {
                StreamEvent::TextDelta(chunk) => remaining.strip_prefix(chunk.as_str()),
                _ => Some(remaining),
            });

        // An open text run can be extended without retracting it. Do not splice
        // new text into a closed item or an open reasoning part. If the snapshot
        // contradicts the deltas, only the snapshot text is authoritative.
        match suffix {
            Some("") => {}
            Some(rest)
                if draft.is_empty()
                    || matches!(
                        draft.last(),
                        Some(StreamEvent::TextDelta(_) | StreamEvent::ReasoningPartDone)
                    ) =>
            {
                self.next(draft, StreamEvent::TextDelta(rest.to_owned()))?;
            }
            _ => {
                self.begin(false)?;
                draft.clear();
                if !text.is_empty() {
                    self.next(draft, StreamEvent::TextDelta(text))?;
                }
            }
        }

        self.send(StreamPreviewEvent::Accepted)?;
        self.open = false;
        Ok(())
    }

    fn require_open(&self) -> Result<(), ReplayError> {
        if let Some(err) = self.refused {
            Err(err)
        } else if self.open {
            Ok(())
        } else {
            Err(ReplayError::NoActiveAttempt)
        }
    }
}

fn append_delta(draft: &mut Vec<StreamEvent>, event: StreamEvent) {
    use StreamEvent::{ReasoningDelta, TextDelta};
    match (draft.last_mut(), event) {
        (Some(TextDelta(s)), TextDelta(t)) | (Some(ReasoningDelta(s)), ReasoningDelta(t)) => {
            s.push_str(&t)
        }
        (_, ev) => draft.push(ev),
    }
}

enum Delivery<'a> {
    Silent, // Maintenance call, never part of the visible reply.
    Direct, // Stream retries disabled.
    Staged, // Append-only sink: publish only on accept.
    Generations(Generations<'a>),
    Live {
        rollback: &'a dyn StreamDraftRollback,
        session_id: &'a str,
        turn_id: &'a str,
        round_index: u64,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub(crate) enum ReplayError {
    #[error("retried stream diverged a second time in the same model round; no tools dispatched")]
    RepeatedConflict,
    #[error("cannot retract the live draft of this model round; retried response discarded")]
    RollbackRefused,
    #[error("host refused the stream preview transition; no tools dispatched")]
    PreviewRefused,
    #[error("stream preview has no active attempt")]
    NoActiveAttempt,
}

/// One model call, *before* digest, history commit and tool dispatch. A retry is
/// a fresh generation, not a byte-range resume. Keep one journal, coalescing
/// adjacent deltas but not crossing reasoning/item boundaries.
pub(crate) struct StreamReplay<'a> {
    sink: &'a dyn EventSinkPort,
    delivery: Delivery<'a>,
    draft: Vec<StreamEvent>,
    index: usize,
    offset: usize,
    retrying_draft: bool,
    replaced: bool,
    completed: bool,
    live_dirty: bool,
}

impl<'a> StreamReplay<'a> {
    /// A negotiated preview sink overrides both direct and legacy rollback
    /// delivery for foreground calls. The ordinary sink remains append-only.
    pub(crate) fn new(
        sink: &'a dyn EventSinkPort,
        session_id: &'a str,
        round: Option<(&'a str, u64)>,
        can_retry_stream: bool,
        preview: Option<&'a dyn StreamPreviewSink>,
    ) -> Self {
        let delivery = match (round, preview) {
            (None, _) => Delivery::Silent,
            (Some((turn_id, round_index)), Some(preview)) => Delivery::Generations(Generations {
                sink: preview,
                id: StreamPreviewId {
                    session_id,
                    turn_id,
                    round_index,
                    call_id: Uuid::new_v4(),
                    attempt: 0,
                    generation: 0,
                },
                open: false,
                refused: None,
            }),
            (Some(_), None) if !can_retry_stream => Delivery::Direct,
            (Some((turn_id, round_index)), None) => match sink.stream_draft_rollback() {
                Some(rollback) => Delivery::Live {
                    rollback,
                    session_id,
                    turn_id,
                    round_index,
                },
                None => Delivery::Staged,
            },
        };
        Self {
            sink,
            delivery,
            draft: Vec::new(),
            index: 0,
            offset: 0,
            retrying_draft: false,
            replaced: false,
            completed: false,
            live_dirty: false,
        }
    }

    /// Start a physical send. In generation mode the previous preview is
    /// retracted *now*, even for identical prefixes or a retry with no deltas.
    pub(crate) fn rewind(&mut self) -> Result<(), ReplayError> {
        if let Delivery::Generations(g) = &mut self.delivery {
            g.begin(true)?;
            self.draft.clear();
            return Ok(());
        }
        self.index = 0;
        self.offset = 0;
        self.completed = false;
        self.retrying_draft = !self.draft.is_empty();
        Ok(())
    }

    /// Call immediately on a failed send, before publishing Retry or sleeping.
    /// Idempotent. Legacy rollback hosts intentionally retain prefix replay.
    pub(crate) fn discard_attempt(&mut self) -> Result<(), ReplayError> {
        if let Delivery::Generations(g) = &mut self.delivery {
            self.draft.clear();
            return g.discard();
        }
        Ok(())
    }

    fn discard_live(&mut self) -> Result<(), ReplayError> {
        if self.live_dirty {
            self.live_dirty = false;
            if let Delivery::Live {
                rollback,
                session_id,
                turn_id,
                round_index,
            } = self.delivery
            {
                if !rollback.discard(session_id, turn_id, round_index) {
                    return Err(ReplayError::RollbackRefused);
                }
            }
        }
        Ok(())
    }

    /// Keep precisely the part *this* attempt has reproduced, including a
    /// partial UTF-8 string at the cursor. Retract before republishing anything.
    fn replace_at_cursor(&mut self) -> Result<(), ReplayError> {
        if self.replaced && matches!(self.delivery, Delivery::Staged) {
            return Err(ReplayError::RepeatedConflict);
        }
        self.discard_live()?;
        self.replaced = true;
        if self.offset != 0 {
            match &mut self.draft[self.index] {
                StreamEvent::TextDelta(s) | StreamEvent::ReasoningDelta(s) => {
                    s.truncate(self.offset)
                }
                _ => unreachable!("offset only advances within a delta"),
            }
            self.index += 1;
            self.offset = 0;
        }
        self.draft.truncate(self.index);
        if matches!(self.delivery, Delivery::Live { .. }) {
            self.live_dirty = !self.draft.is_empty();
            for event in &self.draft {
                self.sink.emit(KernelEvent::Stream(event.clone()));
            }
        }
        Ok(())
    }

    pub(crate) fn next(&mut self, mut event: StreamEvent) -> Result<(), ReplayError> {
        use StreamEvent::{ReasoningDelta, TextDelta};
        if matches!(self.delivery, Delivery::Silent) {
            return Ok(());
        }
        // Waiting heartbeats are transient diagnostics for live hosts: never
        // journalled into the draft or preview, so a retry never replays or
        // reconciles them, yet they still reach the event sink in every
        // foreground delivery mode (including Generations and Staged).
        if let StreamEvent::Waiting { .. } = event {
            self.sink.emit(KernelEvent::Stream(event));
            return Ok(());
        }
        if let Delivery::Generations(g) = &mut self.delivery {
            return g.next(&mut self.draft, event);
        }
        if event == StreamEvent::Completed {
            self.completed = true; // publish only once the adapter actually returns Ok
            return Ok(());
        }
        if matches!(self.delivery, Delivery::Direct) {
            self.sink.emit(KernelEvent::Stream(event));
            return Ok(());
        }
        if let Some(expected) = self.draft.get(self.index) {
            match (expected, &mut event) {
                (TextDelta(old), TextDelta(new)) | (ReasoningDelta(old), ReasoningDelta(new)) => {
                    let remaining = &old[self.offset..];
                    if remaining.starts_with(new.as_str()) {
                        self.offset += new.len();
                        if self.offset == old.len() {
                            self.index += 1;
                            self.offset = 0;
                        }
                        return Ok(());
                    }
                    if self.index + 1 == self.draft.len() && new.starts_with(remaining) {
                        // A larger retry frame covers the rest of the old prefix.
                        new.drain(..remaining.len());
                    } else {
                        self.replace_at_cursor()?;
                    }
                }
                (a, b) if a == b => {
                    self.index += 1;
                    return Ok(());
                }
                _ => self.replace_at_cursor()?,
            }
        }
        if matches!(self.delivery, Delivery::Live { .. }) {
            self.live_dirty = true;
            self.sink.emit(KernelEvent::Stream(event.clone()));
        }
        append_delta(&mut self.draft, event);
        self.index = self.draft.len();
        self.offset = 0;
        Ok(())
    }

    /// A gateway may retry with JSON, only a terminal snapshot, or a shorter
    /// answer. Reconcile against the accepted reply, not unconsumed old deltas.
    pub(crate) fn accept(mut self, final_text: impl FnOnce() -> String) -> Result<(), ReplayError> {
        if let Delivery::Generations(g) = &mut self.delivery {
            g.accept(&mut self.draft, final_text)?;
            for event in self.draft.drain(..) {
                self.sink.emit(KernelEvent::Stream(event));
            }
            self.sink.emit(KernelEvent::Stream(StreamEvent::Completed));
            return Ok(());
        }
        if self.retrying_draft {
            let mut seen = String::new();
            for event in &self.draft[..self.index] {
                if let StreamEvent::TextDelta(s) = event {
                    seen.push_str(s);
                }
            }
            if let Some(StreamEvent::TextDelta(s)) = self.draft.get(self.index) {
                seen.push_str(&s[..self.offset]);
            }
            let text = final_text();
            if let Some(suffix) = text.strip_prefix(&seen) {
                if !suffix.is_empty() {
                    self.next(StreamEvent::TextDelta(suffix.to_owned()))?;
                }
            } else {
                // Inconsistent deltas *within* the winning response: the terminal
                // snapshot is authoritative, subject to the same one-replacement cap.
                self.index = 0;
                self.offset = 0;
                self.replace_at_cursor()?;
                if !text.is_empty() {
                    self.next(StreamEvent::TextDelta(text))?;
                }
            }
            if self.index != self.draft.len() {
                self.replace_at_cursor()?;
            }
        }
        if matches!(self.delivery, Delivery::Staged) {
            for event in self.draft.drain(..) {
                self.sink.emit(KernelEvent::Stream(event));
            }
        }
        if self.completed || self.retrying_draft {
            self.sink.emit(KernelEvent::Stream(StreamEvent::Completed));
        }
        self.live_dirty = false;
        Ok(())
    }
}

impl Drop for StreamReplay<'_> {
    fn drop(&mut self) {
        // Error (including exhausted retries), cancellation or a dropped future:
        // never leave a retractable partial attached to a subsequent model call.
        let _ = self.discard_attempt();
        let _ = self.discard_live();
    }
}

#[cfg(test)]
#[path = "replay_generation_tests.rs"]
mod generation_tests;

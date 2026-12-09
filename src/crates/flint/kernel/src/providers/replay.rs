use super::StreamEvent;

/// A retry is a fresh generation, not a byte-range resume. Reconcile the
/// already published prefix (independent of chunk boundaries). A divergent
/// generation cannot safely be appended to the UI or used to dispatch tools.
#[derive(Default)]
pub(crate) struct StreamReplay {
    published: Vec<StreamEvent>,
    index: usize,
    offset: usize,
}

impl StreamReplay {
    pub(crate) fn rewind(&mut self) {
        self.index = 0;
        self.offset = 0;
    }

    pub(crate) fn caught_up(&self) -> bool {
        self.index == self.published.len()
    }

    pub(crate) fn next(&mut self, mut event: StreamEvent) -> Result<Option<StreamEvent>, ()> {
        use StreamEvent::{ReasoningDelta, TextDelta};
        if let Some(expected) = self.published.get(self.index) {
            match (expected, &mut event) {
                (TextDelta(old), TextDelta(new)) | (ReasoningDelta(old), ReasoningDelta(new)) => {
                    let remaining = &old[self.offset..];
                    if remaining.starts_with(new.as_str()) {
                        self.offset += new.len();
                        if self.offset == old.len() {
                            self.index += 1;
                            self.offset = 0;
                        }
                        return Ok(None);
                    }
                    let suffix = new.strip_prefix(remaining).ok_or(())?;
                    if self.index + 1 != self.published.len() {
                        return Err(());
                    }
                    *new = suffix.to_owned();
                    self.offset = 0;
                }
                (a, b) if a == b => {
                    self.index += 1;
                    return Ok(None);
                }
                _ => return Err(()),
            }
        }
        match (self.published.last_mut(), &event) {
            (Some(TextDelta(s)), TextDelta(t)) | (Some(ReasoningDelta(s)), ReasoningDelta(t)) => {
                s.push_str(t)
            }
            _ => self.published.push(event.clone()),
        }
        self.index = self.published.len();
        Ok(Some(event))
    }
}

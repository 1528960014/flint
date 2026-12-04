//! Opt-in bounded interactive progress communication; reminders ride existing model requests.

use std::time::Instant;

pub const PROGRESS_PROMPT_ADDENDUM: &str = "\n\
## Progress updates\n\
Before your first tool call, state in one sentence what you are about to do. While working, give short updates at\n\
key moments: when you find something, change direction, or hit a blocker. Brief is good; silent is not. One sentence\n\
per update is almost always enough. Use the person's language.\n\
Share useful findings, decisions and next steps, not your internal deliberation. Group related operations into one\n\
update rather than narrating each tool call. Do not invent progress or repeat an update when nothing has changed.\n\
Before a lengthy operation, briefly say what you are doing and why. If work remains, include your update with the\n\
next tool call in the same response: a reply without a tool call ends your turn. Finish with the result, not a promise\n\
to keep working.\n";

pub const PROGRESS_REMINDER: &str = "[harness] The user hasn't heard from you in a while. As you continue, keep them updated when there's something to tell: a finding, a change of plan, or a blocker. One short sentence is enough; don't narrate internal deliberation or invent progress. If work remains, include the update with your next tool call in the same response.";

pub const SILENT_RESPONSES: u32 = 5;
pub const SILENT_SECONDS: f64 = 60.0;
pub const MAX_REMINDERS: u32 = 3;

#[derive(Debug)]
pub struct ProgressReminder {
    since: Instant,
    silent: u32,
    pub sent: u32,
}

impl Default for ProgressReminder {
    fn default() -> Self {
        Self::new()
    }
}

impl ProgressReminder {
    pub fn new() -> Self {
        Self {
            since: Instant::now(),
            silent: 0,
            sent: 0,
        }
    }

    pub fn observe(&mut self, reply_text: &str) {
        if !reply_text.trim().is_empty() {
            self.since = Instant::now();
            self.silent = 0;
            self.sent = 0;
        } else {
            self.silent += 1;
        }
    }

    pub fn next_note(&mut self) -> Option<&'static str> {
        if self.silent == 0 || self.sent >= MAX_REMINDERS {
            return None;
        }
        if self.silent < SILENT_RESPONSES && self.since.elapsed().as_secs_f64() < SILENT_SECONDS {
            return None;
        }
        self.sent += 1;
        self.silent = 0;
        self.since = Instant::now();
        Some(PROGRESS_REMINDER)
    }
}

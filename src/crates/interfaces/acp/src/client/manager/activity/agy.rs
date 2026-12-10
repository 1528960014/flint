//! AGY's launch RPC and the jobs it reports have different lifetimes. Consume
//! only receipts from the native invoke/manage tools, never assistant prose,
//! command stdout, or prompt arguments as evidence that a job exists.
use std::collections::HashMap;

use serde::Deserialize;
use serde_json::Value;
use tokio::time::Instant;
use uuid::Uuid;

#[derive(Clone, Eq, Hash, PartialEq)]
enum Id {
    Agent(Uuid),
    Task(String),
}

#[derive(Default)]
pub(super) struct Managed {
    // A nested agent's list/kill_all pertains to its own children, not its peers.
    jobs: HashMap<Id, (Option<Uuid>, Instant)>,
}

impl Managed {
    pub(super) fn count(&mut self, now: Instant) -> usize {
        self.jobs.retain(|_, (_, expiry)| *expiry > now);
        self.jobs.len()
    }

    pub(super) fn reporter(&mut self, call: &str, expiry: Instant) -> Option<Uuid> {
        // AGY routes a child's live tool as <conversation id>:<tool call id>.
        let (child, _) = call.split_once(':')?;
        let id = child.parse().ok()?;
        if let Some((_, expires)) = self.jobs.get_mut(&Id::Agent(id)) {
            *expires = expiry;
        }
        Some(id)
    }

    fn killed(&mut self, agent: Uuid) {
        let mut subtree = vec![agent];
        self.jobs.remove(&Id::Agent(agent));
        while let Some(parent) = subtree.pop() {
            self.jobs.retain(|id, (owner, _)| {
                if *owner != Some(parent) {
                    return true;
                }
                if let Id::Agent(child) = id {
                    subtree.push(*child);
                }
                false
            });
        }
    }

    fn snapshot(&self, reporter: Option<Uuid>, tasks: bool) -> HashMap<Id, Instant> {
        self.jobs
            .iter()
            .filter(|(id, (owner, _))| *owner == reporter && matches!(id, Id::Task(_)) == tasks)
            .map(|(id, (_, expiry))| (id.clone(), *expiry))
            .collect()
    }
}

pub(super) struct Operation {
    reporter: Option<Uuid>,
    action: Action,
}

enum Action {
    Invoke,
    AgentList(HashMap<Id, Instant>),
    AgentKill(Vec<Uuid>),
    TaskList(HashMap<Id, Instant>),
    TaskKill,
    TaskStatus,
    Schedule,
}

#[derive(Deserialize)]
struct Birth {
    #[serde(rename = "conversationId", alias = "conversation_id")]
    id: Uuid,
}

#[derive(Deserialize)]
struct AgentRow<'a> {
    #[serde(rename = "conversationId")]
    id: Uuid,
    state: &'a str,
}

#[derive(Deserialize)]
struct TaskRow {
    #[serde(rename = "taskId")]
    id: String,
}

impl Operation {
    pub(super) fn from_update(
        update: &Value,
        reporter: Option<Uuid>,
        work: &Managed,
    ) -> Option<Self> {
        let title = update.get("title")?.as_str()?;
        let name = title.strip_prefix("Run ").unwrap_or(title);
        let input = &update["rawInput"];
        let action = input
            .get("Action")
            .or_else(|| input.get("action"))
            .and_then(Value::as_str);
        let action = match (name.strip_prefix("default_api:").unwrap_or(name), action) {
            ("invoke_subagent", _) => Action::Invoke,
            ("manage_subagents", Some("list")) => Action::AgentList(work.snapshot(reporter, false)),
            ("manage_subagents", Some("kill_all")) => Action::AgentKill(
                work.snapshot(reporter, false)
                    .into_keys()
                    .filter_map(|id| match id {
                        Id::Agent(id) => Some(id),
                        _ => None,
                    })
                    .collect(),
            ),
            ("manage_subagents", Some("kill")) => {
                let ids = input
                    .get("ConversationIds")
                    .or_else(|| input.get("conversationIds"))?
                    .as_array()?;
                Action::AgentKill(
                    ids.iter()
                        .filter_map(|id| id.as_str()?.parse().ok())
                        .collect(),
                )
            }
            ("manage_task", Some("list")) => Action::TaskList(work.snapshot(reporter, true)),
            ("manage_task", Some("kill")) => Action::TaskKill,
            ("manage_task", Some("status")) => Action::TaskStatus,
            ("schedule", _) => Action::Schedule,
            _ => return None,
        };
        Some(Self { reporter, action })
    }

    pub(super) fn completed(
        mut self,
        session: &str,
        update: &Value,
        work: &mut Managed,
        expiry: Instant,
    ) {
        let texts = update
            .get("rawOutput")
            .and_then(Value::as_str)
            .into_iter()
            .chain(
                update
                    .get("content")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|block| {
                        block["type"] == "content" && block["content"]["type"] == "text"
                    })
                    .filter_map(|block| block.pointer("/content/text")?.as_str()),
            );
        for text in texts {
            match &mut self.action {
                Action::Invoke => {
                    let Some((header, body)) = text.split_once('\n') else {
                        continue;
                    };
                    if header != "Created the following subagent:"
                        && count(header, "Created the following ", " subagents:").is_none()
                    {
                        continue;
                    }
                    let Some((objects, _)) = body.split_once("\nThe subagent") else {
                        continue;
                    };
                    // One protobuf-JSON SubagentResult per child. Keep only its ID.
                    for birth in serde_json::Deserializer::from_str(objects)
                        .into_iter::<Birth>()
                        .map_while(Result::ok)
                    {
                        work.jobs
                            .insert(Id::Agent(birth.id), (self.reporter, expiry));
                    }
                }
                Action::AgentList(old) => {
                    let Some(rows) = rows::<AgentRow>(text, " active subagent(s):") else {
                        continue;
                    };
                    for row in rows {
                        let id = Id::Agent(row.id);
                        let old_stamp = old.remove(&id);
                        match row.state {
                            "idle" | "errored" => {
                                if work.jobs.get(&id).is_some_and(|(owner, stamp)| {
                                    *owner == self.reporter && Some(*stamp) == old_stamp
                                }) {
                                    work.jobs.remove(&id);
                                }
                            }
                            "running"
                            | "canceling"
                            | "waiting_for_input"
                            | "waiting_for_message"
                            | "waiting_for_dependents" => {
                                work.jobs.insert(id, (self.reporter, expiry));
                            }
                            _ => {}
                        }
                    }
                    release_absent(old, work);
                }
                Action::TaskList(old) => {
                    if text != "No background tasks are currently running." {
                        let Some(rows) =
                            rows::<TaskRow>(text, " background task(s) currently running:")
                        else {
                            continue;
                        };
                        for row in rows {
                            let id = Id::Task(row.id);
                            old.remove(&id);
                            work.jobs.insert(id, (self.reporter, expiry));
                        }
                    }
                    release_absent(old, work);
                }
                Action::AgentKill(ids) => {
                    if text == "No active subagents to kill."
                        || text.lines().next().is_some_and(|line| {
                            count(
                                line,
                                "Successfully killed ",
                                " subagent(s) and their descendants.",
                            )
                            .is_some()
                        })
                    {
                        for id in ids.iter() {
                            work.killed(*id);
                        }
                    }
                }
                Action::Schedule => {
                    // A native timer, unlike a shell command, cannot print
                    // arbitrary stdout in place of its launch acknowledgement.
                    if let Some(id) =
                        text.strip_prefix("Tool is running as a background task with task id: ")
                    {
                        if let Some((owner, index)) = id.rsplit_once("/task-") {
                            let same_owner = self.reporter.map_or_else(
                                || owner == session,
                                |child| owner.parse::<Uuid>().ok() == Some(child),
                            );
                            if same_owner && index.parse::<u64>().is_ok() {
                                work.jobs
                                    .insert(Id::Task(id.to_owned()), (self.reporter, expiry));
                            }
                        }
                    } else if let Some(id) = text
                        .strip_prefix("Scheduled timer of ")
                        .and_then(|s| s.split_once(" (task \""))
                        .and_then(|(_, tail)| tail.strip_suffix("\") has expired."))
                    {
                        work.jobs.remove(&Id::Task(id.to_owned()));
                    }
                }
                Action::TaskStatus => {
                    // Only settle a previously identified native job. Do not
                    // inspect its progress text or the command log below it.
                    let mut lines = text.lines();
                    if let (Some(id), Some(status)) = (
                        lines.next().and_then(|s| s.strip_prefix("Task: ")),
                        lines.next().and_then(|s| s.strip_prefix("Status: ")),
                    ) {
                        let job = Id::Task(id.to_owned());
                        match status {
                            "DONE" | "ERROR" | "CANCELLED" | "CANCELED" => {
                                work.jobs.remove(&job);
                            }
                            "RUNNING" => {
                                if let Some((_, deadline)) = work.jobs.get_mut(&job) {
                                    *deadline = expiry;
                                }
                            }
                            _ => {}
                        }
                    }
                }
                Action::TaskKill => {
                    if let Some(id) = text
                        .strip_prefix("Task \"")
                        .and_then(|s| s.strip_suffix("\" cancelled."))
                    {
                        work.jobs.remove(&Id::Task(id.to_owned()));
                    }
                }
            }
        }
    }
}

// A list is a snapshot, not a blanket clear: keep jobs started or reporting
// new activity while the query was in flight.
fn release_absent(old: &HashMap<Id, Instant>, work: &mut Managed) {
    work.jobs
        .retain(|id, (_, stamp)| old.get(id) != Some(stamp));
}

fn count(line: &str, prefix: &str, suffix: &str) -> Option<usize> {
    line.strip_prefix(prefix)?
        .strip_suffix(suffix)?
        .parse()
        .ok()
}
fn rows<'a, T: Deserialize<'a>>(text: &'a str, suffix: &str) -> Option<Vec<T>> {
    let (header, body) = text.split_once('\n')?;
    let n = count(header, "You have ", suffix)?;
    let rows: Vec<T> = serde_json::from_str(body).ok()?;
    (n == rows.len()).then_some(rows)
}

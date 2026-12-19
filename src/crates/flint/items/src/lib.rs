//! Flint Items persistence. Each writer owns a short SQLite transaction; SQLite
//! serializes writers across Desktop, CLI and agent processes.

pub mod attachments;

use anyhow::{anyhow, bail, Context, Result};
use chrono::Utc;
use rusqlite::{params, Connection, OptionalExtension, Row, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt::Write as _;
use std::path::{Path, PathBuf};
use std::time::Duration;
use uuid::Uuid;

pub const ITEM_UPDATED: &str = "flint://item-updated";

const MIGRATE_V1: &str = "
    CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, number INTEGER UNIQUE NOT NULL,
        version INTEGER NOT NULL DEFAULT 1, title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '', done_means TEXT NOT NULL,
        status TEXT NOT NULL, waiting_note TEXT, workspace_path TEXT,
        session_id TEXT, questions_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS item_links (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
        kind TEXT NOT NULL, target TEXT NOT NULL, label TEXT, status TEXT,
        created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS item_links_item ON item_links(item_id);
    CREATE TABLE IF NOT EXISTS item_events (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id),
        seq INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL,
        body TEXT NOT NULL, metadata_json TEXT, created_at TEXT NOT NULL,
        UNIQUE(item_id, seq)
    );";

const MIGRATE_V2: &str = "
    ALTER TABLE items ADD COLUMN last_event_id TEXT;
    ALTER TABLE item_events ADD COLUMN request_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS item_events_request
        ON item_events(item_id, request_id) WHERE request_id IS NOT NULL;
    PRAGMA user_version = 2;";

const MIGRATE_V3: &str = "
    ALTER TABLE items ADD COLUMN owner_json TEXT;
    ALTER TABLE items ADD COLUMN made_by_json TEXT;
    ALTER TABLE items ADD COLUMN origin_json TEXT;
    ALTER TABLE items ADD COLUMN close_note TEXT;
    ALTER TABLE items ADD COLUMN waiting_at TEXT;
    ALTER TABLE items ADD COLUMN waiting_ask_event_id TEXT;
    ALTER TABLE items ADD COLUMN others_last_event_id TEXT;
    ALTER TABLE items ADD COLUMN snoozed_until TEXT;
    ALTER TABLE items ADD COLUMN mail_state TEXT;
    ALTER TABLE item_events ADD COLUMN actor_json TEXT;
    ALTER TABLE item_events ADD COLUMN action TEXT;
    ALTER TABLE item_events ADD COLUMN mail TEXT;
    PRAGMA user_version = 3;";

const ITEM_COLUMNS: &str = "id, number, version, title, description, done_means, status,
    waiting_note, workspace_path, session_id, questions_json, created_at, updated_at, last_event_id,
    owner_json, made_by_json, origin_json, close_note, waiting_at, waiting_ask_event_id,
    others_last_event_id, snoozed_until, mail_state";
const EVENT_COLUMNS: &str = "id, item_id, seq, kind, author, body, metadata_json, created_at,
    actor_json, action, mail";

macro_rules! wire_enum {
    ($type:ident { $($variant:ident => $wire:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        pub enum $type {
            $(#[serde(rename = $wire)] $variant),+
        }
        impl std::fmt::Display for $type {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str(match self { $(Self::$variant => $wire),+ })
            }
        }
        impl std::str::FromStr for $type {
            type Err = anyhow::Error;
            fn from_str(value: &str) -> Result<Self> {
                match value {
                    $($wire => Ok(Self::$variant),)+
                    _ => bail!("Invalid {}: {value}", stringify!($type)),
                }
            }
        }
    };
}

wire_enum!(ItemStatus {
    Planned => "planned",
    InProgress => "in_progress",
    NeedsYou => "needs_you",
    Waiting => "waiting",
    Done => "done",
    Cancelled => "cancelled",
});
wire_enum!(LinkKind {
    Worker => "worker",
    Pr => "pr",
    Url => "url",
    Session => "session",
    Worktree => "worktree",
    Dispatch => "dispatch",
    File => "file",
    Automation => "automation",
});

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemQuestion {
    pub id: String,
    pub prompt: String,
    #[serde(default)]
    pub options: Vec<ItemQuestionOption>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gist: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub multi: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemQuestionOption {
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recommended: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintItem {
    pub id: String,
    pub number: i64,
    pub version: i64,
    pub title: String,
    pub description: String,
    pub done_means: String,
    pub status: ItemStatus,
    pub waiting_note: Option<String>,
    pub workspace_path: Option<String>,
    pub session_id: Option<String>,
    pub questions: Vec<ItemQuestion>,
    pub links: Vec<ItemLink>,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub made_by: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub close_note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting_ask_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub others_last_event_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mail_state: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemLink {
    pub id: String,
    pub item_id: String,
    pub kind: LinkKind,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEvent {
    pub id: String,
    pub item_id: String,
    pub seq: i64,
    pub kind: String,
    pub author: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
    pub created_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actor: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mail: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentImage {
    pub path: String,
    pub name: String,
    pub bytes: u64,
    pub mime: String,
}

#[derive(Clone, Copy)]
pub struct ItemActor<'a> {
    author: &'a str,
    session_id: Option<&'a str>,
}

impl<'a> ItemActor<'a> {
    pub fn agent(session_id: Option<&'a str>) -> Self {
        Self {
            author: "agent",
            session_id,
        }
    }
}

impl<'a> From<&'a str> for ItemActor<'a> {
    fn from(author: &'a str) -> Self {
        Self {
            author,
            session_id: None,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemEventsPage {
    pub events: Vec<ItemEvent>,
    pub next_cursor: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemDetail {
    #[serde(flatten)]
    pub item: FlintItem,
    pub events: Vec<ItemEvent>,
}

/// Both the CLI's human-readable number and the desktop's UUID identify the
/// same record. Do not map one to the other outside the transaction.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum ItemKey {
    Id(String),
    Number(i64),
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateItem {
    pub title: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub done_means: String,
    pub workspace_path: Option<String>,
    pub session_id: Option<String>,
    #[serde(default)]
    pub owner: Option<Value>,
    #[serde(default)]
    pub made_by: Option<Value>,
    #[serde(default)]
    pub origin: Option<Value>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateItem {
    pub expected_version: Option<i64>,
    pub title: Option<String>,
    pub description: Option<String>,
    pub done_means: Option<String>,
    pub status: Option<ItemStatus>,
    #[serde(default, deserialize_with = "nullable_text")]
    pub waiting_note: Option<String>,
    pub workspace_path: Option<String>,
    pub session_id: Option<String>,
    pub questions: Option<Vec<ItemQuestion>>,
    pub comment: Option<String>,
    #[serde(default)]
    pub owner: Option<Value>,
    #[serde(default, deserialize_with = "nullable_text")]
    pub snoozed_until: Option<String>,
    #[serde(default, deserialize_with = "nullable_text")]
    pub mail_state: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddItemLink {
    pub kind: LinkKind,
    pub target: String,
    pub label: Option<String>,
    pub status: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseItem {
    pub status: ItemStatus,
    pub expected_version: Option<i64>,
    pub reason: Option<String>,
}

fn nullable_text<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<String>, D::Error> {
    Ok(Some(
        Option::<String>::deserialize(deserializer)?.unwrap_or_default(),
    ))
}

#[derive(Debug, Clone)]
pub struct ItemStore {
    path: PathBuf,
    workspace_root: Option<PathBuf>,
}

#[cfg(feature = "workspace-watch")]
pub struct ItemWatch {
    _connection: Connection,
    _watcher: notify::RecommendedWatcher,
    changed: std::sync::Arc<tokio::sync::Notify>,
    cursor: i64,
}

#[cfg(feature = "workspace-watch")]
impl ItemWatch {
    pub fn cursor(&self) -> i64 {
        self.cursor
    }

    pub async fn changed(&mut self) {
        self.changed.notified().await;
    }

    pub fn rescan(&self) {
        self.changed.notify_one();
    }
}

impl ItemStore {
    pub fn product() -> Result<Self> {
        let paths = flint_host_paths::try_resolve_host_paths().map_err(anyhow::Error::msg)?;
        Ok(Self::at(paths.user_data_dir().join("flint_items.db")))
    }

    pub fn at(path: PathBuf) -> Self {
        Self {
            path,
            workspace_root: None,
        }
    }

    /// Restrict item access to records explicitly assigned to this canonical local root.
    pub fn for_workspace(mut self, canonical_root: PathBuf) -> Self {
        self.workspace_root = Some(canonical_root);
        self
    }

    fn in_workspace(&self, item: &FlintItem) -> bool {
        self.workspace_root.as_ref().is_none_or(|root| {
            item.workspace_path.as_deref().is_some_and(|path| {
                let path = Path::new(path);
                path.is_absolute() && dunce::canonicalize(path).is_ok_and(|path| path == *root)
            })
        })
    }

    fn find(&self, db: &Connection, key: &ItemKey) -> Result<FlintItem> {
        find_optional(db, key)?
            .filter(|item| self.in_workspace(item))
            .ok_or_else(|| anyhow!("Item not found: {key:?}"))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    fn connect(&self) -> Result<Connection> {
        static INIT_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

        if let Some(parent) = self.path.parent().filter(|p| !p.as_os_str().is_empty()) {
            std::fs::create_dir_all(parent)?;
        }
        let mut db = Connection::open(&self.path)
            .with_context(|| format!("Open Flint Items database at {}", self.path.display()))?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.pragma_update(None, "foreign_keys", true)?;
        // Avoid acquiring a schema write lock for every list or watcher read.
        let schema: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if schema < 3 {
            // Serialize concurrent first-time WAL transitions and schema migrations
            // in-process; SQLite's `PRAGMA journal_mode=WAL` can return SQLITE_BUSY
            // immediately despite `busy_timeout` when many threads open a fresh DB.
            let _init_guard = INIT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let schema: i64 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
            if schema == 0 {
                let mut mode = String::new();
                let mut last_err = None;
                for attempt in 0..20 {
                    match db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get::<_, String>(0)) {
                        Ok(m) => {
                            mode = m;
                            last_err = None;
                            break;
                        }
                        Err(rusqlite::Error::SqliteFailure(err, _))
                            if matches!(
                                err.code,
                                rusqlite::ErrorCode::DatabaseBusy
                                    | rusqlite::ErrorCode::DatabaseLocked
                            ) && attempt < 19 =>
                        {
                            last_err = Some(rusqlite::Error::SqliteFailure(err, None));
                            std::thread::sleep(Duration::from_millis(25));
                        }
                        Err(err) => return Err(err.into()),
                    }
                }
                if let Some(err) = last_err {
                    return Err(err.into());
                }
                if !mode.eq_ignore_ascii_case("wal") {
                    bail!("Flint Items database does not support WAL: {mode}");
                }
            }
            if schema < 3 {
                let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                // Another process may have migrated while we waited for the lock.
                let schema: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
                if schema == 0 {
                    tx.execute_batch(MIGRATE_V1)?;
                }
                if schema < 2 {
                    tx.execute_batch(MIGRATE_V2)?;
                }
                if schema < 3 {
                    tx.execute_batch(MIGRATE_V3)?;
                }
                tx.commit()?;
            }
        }
        Ok(db)
    }

    pub fn list(&self, all: bool) -> Result<Vec<FlintItem>> {
        let mut db = self.connect()?;
        let db = db.transaction()?;
        let mut query = db.prepare(&format!(
            "SELECT {ITEM_COLUMNS} FROM items
             WHERE ?1 OR status NOT IN ('done', 'cancelled') ORDER BY number"
        ))?;
        let mut items = collect(query.query_map([all], read_item)?)?;
        items.retain(|item| self.in_workspace(item));
        for item in &mut items {
            item.links = read_links(&db, &item.id)?;
        }
        Ok(items)
    }

    pub fn get(&self, key: &ItemKey) -> Result<ItemDetail> {
        self.get_optional(key)?
            .ok_or_else(|| anyhow!("Item not found: {key:?}"))
    }

    pub fn get_optional(&self, key: &ItemKey) -> Result<Option<ItemDetail>> {
        let mut db = self.connect()?;
        let tx = db.transaction()?;
        find_optional(&tx, key)?
            .filter(|item| self.in_workspace(item))
            .map(|item| detail(&tx, item))
            .transpose()
    }

    pub fn get_item(&self, key: &ItemKey) -> Result<Option<FlintItem>> {
        let mut db = self.connect()?;
        let tx = db.transaction()?;
        let Some(mut item) = find_optional(&tx, key)?.filter(|item| self.in_workspace(item)) else {
            return Ok(None);
        };
        item.links = read_links(&tx, &item.id)?;
        Ok(Some(item))
    }

    pub fn events_page(
        &self,
        key: &ItemKey,
        after_seq: Option<i64>,
        limit: Option<u32>,
    ) -> Result<ItemEventsPage> {
        self.read_events_page(key, after_seq, limit, false)
    }

    pub fn newest_events_page(
        &self,
        key: &ItemKey,
        before_seq: Option<i64>,
        limit: Option<u32>,
    ) -> Result<ItemEventsPage> {
        self.read_events_page(key, before_seq, limit, true)
    }

    fn read_events_page(
        &self,
        key: &ItemKey,
        cursor: Option<i64>,
        limit: Option<u32>,
        newest_first: bool,
    ) -> Result<ItemEventsPage> {
        let limit = limit.unwrap_or(50).clamp(1, 100) as usize;
        let db = self.connect()?;
        let id = self.find(&db, key)?.id;
        let (bound, operator, order) = if newest_first {
            (cursor.unwrap_or(i64::MAX), "<", "DESC")
        } else {
            (cursor.unwrap_or(0), ">", "ASC")
        };
        let mut query = db.prepare(&format!(
            "SELECT {EVENT_COLUMNS} FROM item_events WHERE item_id = ?1 AND seq {operator} ?2 ORDER BY seq {order} LIMIT ?3"
        ))?;
        let mut events = collect(query.query_map(params![id, bound, limit + 1], read_event)?)?;
        let next_cursor = if events.len() > limit {
            events.pop();
            events.last().map(|event| event.seq)
        } else {
            None
        };
        if newest_first {
            events.reverse();
        }
        Ok(ItemEventsPage {
            events,
            next_cursor,
        })
    }

    pub fn create<'a>(
        &self,
        input: CreateItem,
        author: impl Into<ItemActor<'a>>,
    ) -> Result<ItemDetail> {
        required("title", &input.title)?;
        let mut input = input;
        if let Some(root) = &self.workspace_root {
            input.workspace_path = Some(root.to_string_lossy().into_owned());
        }
        let actor = author.into();
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let id = new_id();
        let now = now();
        let owner_json = encode_optional_json(&input.owner)?;
        let made_by = input.made_by.unwrap_or_else(|| actor_value(actor));
        let made_by_json = Some(serde_json::to_string(&made_by)?);
        let origin = input.origin.or_else(|| {
            if input.session_id.is_some() || input.workspace_path.is_some() {
                Some(serde_json::json!({
                    "sessionId": input.session_id,
                    "workspacePath": input.workspace_path,
                }))
            } else {
                None
            }
        });
        let origin_json = encode_optional_json(&origin)?;
        tx.execute(
            "INSERT INTO items (id, number, title, description, done_means, status,
                 workspace_path, session_id, created_at, updated_at, owner_json, made_by_json,
                 origin_json, mail_state)
             VALUES (?1, (SELECT COALESCE(MAX(number), 0) + 1 FROM items), ?2, ?3, ?4,
                 'planned', ?5, ?6, ?7, ?7, ?8, ?9, ?10, 'none')",
            params![
                id,
                input.title,
                input.description,
                input.done_means,
                input.workspace_path,
                input.session_id,
                now,
                owner_json,
                made_by_json,
                origin_json
            ],
        )?;
        let mut item = self.find(&tx, &ItemKey::Id(id))?;
        append(
            &tx,
            &mut item,
            "created",
            actor,
            &input.title,
            Value::Null,
            &now,
        )?;
        let result = detail(&tx, item)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn update<'a>(
        &self,
        key: &ItemKey,
        patch: UpdateItem,
        author: impl Into<ItemActor<'a>>,
    ) -> Result<ItemDetail> {
        let author = author.into();
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut item = self.find(&tx, key)?;
        let previous = item.status;
        if let Some(title) = patch.title {
            required("title", &title)?;
            item.title = title;
        }
        if let Some(done_means) = patch.done_means {
            required("doneMeans", &done_means)?;
            item.done_means = done_means;
        }
        if let Some(description) = patch.description {
            item.description = description;
        }
        if let Some(note) = patch.waiting_note {
            item.waiting_note = nonempty(note);
        }
        if let Some(workspace) = patch.workspace_path {
            item.workspace_path = nonempty(workspace);
        }
        if let Some(session) = patch.session_id {
            item.session_id = nonempty(session);
        }
        if !self.in_workspace(&item) {
            bail!("Cannot move an item outside its workspace");
        }
        if let Some(owner) = patch.owner {
            item.owner = if owner.is_null() { None } else { Some(owner) };
        }
        if let Some(snoozed_until) = patch.snoozed_until {
            item.snoozed_until = nonempty(snoozed_until);
        }
        if let Some(mail_state) = patch.mail_state {
            item.mail_state = nonempty(mail_state);
        }
        if let Some(mut questions) = patch.questions {
            for question in &mut questions {
                required("prompt", &question.prompt)?;
                append(
                    &tx,
                    &mut item,
                    "asked",
                    author,
                    &question.prompt,
                    serde_json::json!({"questionId": question.id}),
                    &now(),
                )?;
                if question.event_id.is_none() {
                    question.event_id = item.last_event_id.clone();
                }
                item.waiting_ask_event_id = item.last_event_id.clone();
            }
            item.questions = questions;
        }
        let now = now();
        if let Some(status) = patch.status {
            item.status = status;
            if status == ItemStatus::Waiting && previous != ItemStatus::Waiting {
                item.waiting_at = Some(now.clone());
            } else if status != ItemStatus::Waiting {
                item.waiting_at = None;
            }
            if status != ItemStatus::NeedsYou {
                item.waiting_ask_event_id = None;
            }
        }
        if let Some(comment) = patch.comment.as_deref() {
            comment_in(&tx, &mut item, author, comment, None, None, &[], &now)?;
        }
        let changed = (previous != item.status).then(|| {
            serde_json::json!({
                "previousStatus": previous, "status": item.status,
            })
        });
        save(&tx, &mut item, patch.expected_version, &now)?;
        if let Some(change) = changed {
            let status = item.status.to_string();
            append(
                &tx,
                &mut item,
                "status_changed",
                author,
                &status,
                change,
                &now,
            )?;
        } else if patch.comment.is_none() {
            append(
                &tx,
                &mut item,
                "comment",
                ItemActor {
                    author: "system",
                    ..author
                },
                "Item details updated",
                comment_metadata(None, None, &[], false),
                &now,
            )?;
        }
        let result = detail(&tx, item)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn comment<'a>(
        &self,
        key: &ItemKey,
        author: impl Into<ItemActor<'a>>,
        text: &str,
        question_id: Option<&str>,
        request_id: Option<&str>,
        images: &[CommentImage],
    ) -> Result<ItemEvent> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut item = self.find(&tx, key)?;
        if let Some(request_id) = request_id {
            if let Some(event) = find_comment(&tx, &item.id, request_id)? {
                return Ok(event);
            }
        }
        let now = now();
        comment_in(
            &tx,
            &mut item,
            author.into(),
            text,
            question_id,
            request_id,
            images,
            &now,
        )?;
        save(&tx, &mut item, None, &now)?;
        let event = tx.query_row(
            &format!("SELECT {EVENT_COLUMNS} FROM item_events WHERE id = ?1"),
            [&item.last_event_id],
            read_event,
        )?;
        tx.commit()?;
        Ok(event)
    }

    pub fn comment_by_request(&self, item_id: &str, request_id: &str) -> Result<Option<ItemEvent>> {
        find_comment(&self.connect()?, item_id, request_id)
    }

    pub fn link<'a>(
        &self,
        key: &ItemKey,
        author: impl Into<ItemActor<'a>>,
        link: AddItemLink,
    ) -> Result<ItemDetail> {
        required("target", &link.target)?;
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut item = self.find(&tx, key)?;
        let now = now();
        add_link(&tx, &item.id, &link, &now)?;
        save(&tx, &mut item, None, &now)?;
        append(
            &tx,
            &mut item,
            "linked",
            author.into(),
            &link.target,
            serde_json::json!({"kind": link.kind}),
            &now,
        )?;
        let result = detail(&tx, item)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn close<'a>(
        &self,
        key: &ItemKey,
        input: CloseItem,
        author: impl Into<ItemActor<'a>>,
    ) -> Result<ItemDetail> {
        let body = input.reason.as_deref().unwrap_or_default();
        if !matches!(input.status, ItemStatus::Done | ItemStatus::Cancelled) {
            bail!("Closing an item requires done or cancelled status");
        }
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut item = self.find(&tx, key)?;
        let previous = item.status;
        item.status = input.status;
        item.questions.clear();
        item.waiting_note = None;
        item.waiting_at = None;
        item.waiting_ask_event_id = None;
        item.snoozed_until = None;
        item.close_note = input.reason.clone().and_then(nonempty);
        let now = now();
        save(&tx, &mut item, input.expected_version, &now)?;
        append(
            &tx,
            &mut item,
            "status_changed",
            author.into(),
            body,
            serde_json::json!({"previousStatus": previous, "status": input.status}),
            &now,
        )?;
        let result = detail(&tx, item)?;
        tx.commit()?;
        Ok(result)
    }

    #[cfg(feature = "workspace-watch")]
    pub fn watch(&self) -> Result<ItemWatch> {
        use notify::{Event, RecursiveMode, Watcher};
        use std::ffi::OsString;

        // Keep one connection alive: SQLite otherwise removes and recreates
        // the WAL on every read, generating notifications for our own scans.
        let connection = self.connect()?;
        let cursor = connection.query_row(
            "SELECT COALESCE(MAX(rowid), 0) FROM item_events",
            [],
            |row| row.get(0),
        )?;
        let file = self.path.file_name().context("Item DB filename missing")?;
        let mut wal = OsString::from(file);
        wal.push("-wal");
        let file = OsString::from(file);
        let changed = std::sync::Arc::new(tokio::sync::Notify::new());
        let wake = changed.clone();
        let mut watcher =
            notify::recommended_watcher(move |result: notify::Result<Event>| match result {
                Ok(event)
                    if event.need_rescan()
                        || event.paths.iter().any(|path| {
                            path.file_name()
                                .is_some_and(|name| name == wal || name == file)
                        }) =>
                {
                    wake.notify_one()
                }
                Err(error) => {
                    log::warn!("Flint item file watcher reported an error: {error}");
                    wake.notify_one();
                }
                _ => (),
            })?;
        watcher.watch(
            self.path.parent().context("Item DB parent missing")?,
            RecursiveMode::NonRecursive,
        )?;
        changed.notify_one(); // Cover commits between the initial cursor and watcher registration.
        Ok(ItemWatch {
            _connection: connection,
            _watcher: watcher,
            changed,
            cursor,
        })
    }

    pub fn record_worker(
        &self,
        key: &ItemKey,
        worker_id: &str,
        status: &str,
        body: &str,
        metadata: &Value,
    ) -> Result<()> {
        let mut db = self.connect()?;
        let tx = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut item = self.find(&tx, key)?;
        let now = now();
        let updated = tx.execute(
            "UPDATE item_links SET status = ?1 WHERE item_id = ?2 AND kind = 'worker' AND target = ?3",
            params![status, item.id, worker_id],
        )?;
        if updated == 0 {
            add_link(
                &tx,
                &item.id,
                &AddItemLink {
                    kind: LinkKind::Worker,
                    target: worker_id.to_owned(),
                    label: None,
                    status: Some(status.to_owned()),
                },
                &now,
            )?;
        }
        save(&tx, &mut item, None, &now)?;
        append(
            &tx,
            &mut item,
            "worker_update",
            "worker".into(),
            body,
            metadata.clone(),
            &now,
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn event_cursor(&self) -> Result<i64> {
        Ok(self.connect()?.query_row(
            "SELECT COALESCE(MAX(rowid), 0) FROM item_events",
            [],
            |row| row.get(0),
        )?)
    }

    pub fn events_after(&self, cursor: i64) -> Result<Vec<(i64, ItemEvent)>> {
        let db = self.connect()?;
        let mut query = db.prepare(&format!(
            "SELECT {EVENT_COLUMNS}, rowid FROM item_events WHERE rowid > ?1 ORDER BY rowid"
        ))?;
        let rows = query.query_map([cursor], |row| Ok((row.get(11)?, read_event(row)?)))?;
        collect(rows)
    }
}

/// Format a batch of item notifications as data, not as instructions from the sender.
pub fn item_mail_text(item: &FlintItem, events: &[ItemEvent]) -> String {
    let mut mail = format!(
        "Flint Item #{} ({}), current status: {}\n",
        item.number, item.id, item.status
    );
    mail_fence(&mut mail, &item.title);
    for event in events {
        let _ = write!(
            mail,
            "\n{} [{}] (event e{})",
            event.kind, event.author, event.seq
        );
        let metadata = event.metadata.as_ref();
        let status = metadata.and_then(|m| m["status"].as_str());
        if event.kind == "status_changed" {
            let previous = metadata
                .and_then(|m| m["previousStatus"].as_str())
                .unwrap_or("unknown");
            let _ = write!(mail, ": {previous} → {}", status.unwrap_or("unknown"));
        }
        mail.push('\n');
        if !event.body.is_empty() {
            mail_fence(&mut mail, &event.body);
        }
        if let Some(images) = metadata
            .and_then(|m| m["images"].as_array())
            .filter(|images| !images.is_empty())
        {
            mail.push_str("Image paths on the item host (JSON strings):\n");
            for image in images {
                if let Some(path @ Value::String(_)) = image.get("path") {
                    let _ = writeln!(mail, "- {path}");
                }
            }
        }
        let next = match (event.kind.as_str(), status) {
            ("answered", _) | ("status_changed", Some("in_progress")) => {
                Some("Continue the item using its latest context.")
            }
            ("status_changed", Some("needs_you")) => {
                Some("Wait for the owner to answer any open questions.")
            }
            ("status_changed", Some("waiting")) => Some("Review the blocker before resuming work."),
            ("status_changed", Some("done" | "cancelled")) => {
                Some("Do not resume a closed item unless it is reopened.")
            }
            ("created", _) | ("status_changed", Some("planned")) => {
                Some("Review the item and its done criteria before starting.")
            }
            _ => None,
        };
        if let Some(next) = next {
            let _ = writeln!(mail, "Next: {next}");
        }
    }
    mail.push_str("\nCheck item state before acting; newer events may supersede this mail.");
    mail
}

fn mail_fence(mail: &mut String, body: &str) {
    let longest = body.split(|ch| ch != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(3.max(longest + 1));
    let _ = writeln!(mail, "{fence}\n{body}\n{fence}");
}

fn find_optional(db: &Connection, key: &ItemKey) -> Result<Option<FlintItem>> {
    let found = match key {
        ItemKey::Id(id) => db.query_row(
            &format!("SELECT {ITEM_COLUMNS} FROM items WHERE id = ?1"),
            [id],
            read_item,
        ),
        ItemKey::Number(number) => db.query_row(
            &format!("SELECT {ITEM_COLUMNS} FROM items WHERE number = ?1"),
            [number],
            read_item,
        ),
    }
    .optional()?;
    Ok(found)
}

fn find_comment(db: &Connection, item_id: &str, request_id: &str) -> Result<Option<ItemEvent>> {
    Ok(db
        .query_row(
            &format!(
                "SELECT {EVENT_COLUMNS} FROM item_events WHERE item_id = ?1 AND request_id = ?2"
            ),
            params![item_id, request_id],
            read_event,
        )
        .optional()?)
}

fn detail(db: &Connection, mut item: FlintItem) -> Result<ItemDetail> {
    let mut event_query = db.prepare(&format!(
        "SELECT {EVENT_COLUMNS} FROM item_events WHERE item_id = ?1 ORDER BY seq"
    ))?;
    let events = collect(event_query.query_map([&item.id], read_event)?)?;
    item.links = read_links(db, &item.id)?;
    Ok(ItemDetail { item, events })
}

fn read_links(db: &Connection, id: &str) -> Result<Vec<ItemLink>> {
    let mut link_query = db.prepare(
        "SELECT id, item_id, kind, target, label, status, created_at FROM item_links WHERE item_id = ?1 ORDER BY rowid",
    )?;
    let rows = link_query.query_map([id], |row| {
        Ok(ItemLink {
            id: row.get(0)?,
            item_id: row.get(1)?,
            kind: parse_column(row, 2)?,
            target: row.get(3)?,
            label: row.get(4)?,
            status: row.get(5)?,
            created_at: row.get(6)?,
        })
    })?;
    collect(rows)
}

fn save(db: &Connection, item: &mut FlintItem, expected: Option<i64>, now: &str) -> Result<()> {
    let owner_json = encode_optional_json(&item.owner)?;
    let made_by_json = encode_optional_json(&item.made_by)?;
    let origin_json = encode_optional_json(&item.origin)?;
    let changed = db.execute(
        "UPDATE items SET version = version + 1, title = ?1, description = ?2, done_means = ?3,
         status = ?4, waiting_note = ?5, workspace_path = ?6, session_id = ?7,
         questions_json = ?8, updated_at = ?9, owner_json = ?10, made_by_json = ?11,
         origin_json = ?12, close_note = ?13, waiting_at = ?14, waiting_ask_event_id = ?15,
         snoozed_until = ?16, mail_state = ?17 WHERE id = ?18 AND version = ?19",
        params![
            item.title,
            item.description,
            item.done_means,
            item.status.to_string(),
            item.waiting_note,
            item.workspace_path,
            item.session_id,
            serde_json::to_string(&item.questions)?,
            now,
            owner_json,
            made_by_json,
            origin_json,
            item.close_note,
            item.waiting_at,
            item.waiting_ask_event_id,
            item.snoozed_until,
            item.mail_state,
            item.id,
            expected.unwrap_or(item.version)
        ],
    )?;
    if changed != 1 {
        bail!(
            "version_conflict: item #{} is at version {}, expected {}",
            item.number,
            item.version,
            expected.unwrap_or(item.version)
        );
    }
    item.version += 1;
    item.updated_at = now.to_owned();
    Ok(())
}

fn add_link(db: &Connection, item_id: &str, link: &AddItemLink, now: &str) -> Result<()> {
    db.execute(
        "INSERT INTO item_links (id, item_id, kind, target, label, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            new_id(),
            item_id,
            link.kind.to_string(),
            link.target,
            link.label,
            link.status,
            now
        ],
    )?;
    Ok(())
}

fn append(
    db: &Connection,
    item: &mut FlintItem,
    kind: &str,
    actor: ItemActor<'_>,
    body: &str,
    mut metadata: Value,
    now: &str,
) -> Result<()> {
    if metadata.get("sessionId").is_none() {
        metadata["sessionId"] = serde_json::json!(item.session_id);
    }
    metadata["number"] = serde_json::json!(item.number);
    if let Some(session_id) = actor.session_id {
        metadata["actorSessionId"] = serde_json::json!(session_id);
    }
    let request_id = if kind == "comment" {
        metadata["requestId"].as_str()
    } else {
        None
    };
    let id = new_id();
    let actor_json = serde_json::to_string(&actor_value(actor))?;
    let action = match kind {
        "status_changed" => metadata
            .get("status")
            .and_then(Value::as_str)
            .map(|status| format!("moved to {status}")),
        "asked" => Some("asked a question".to_string()),
        "answered" => Some("answered question".to_string()),
        _ => None,
    };
    let mail = if actor.author != "owner" {
        Some("pending")
    } else {
        None
    };
    db.execute(
        "INSERT INTO item_events (id, item_id, seq, kind, author, body, metadata_json, created_at, request_id, actor_json, action, mail)
         VALUES (?1, ?2, (SELECT COALESCE(MAX(seq), 0) + 1 FROM item_events WHERE item_id = ?2),
                 ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            id,
            item.id,
            kind,
            actor.author,
            body,
            metadata.to_string(),
            now,
            request_id,
            actor_json,
            action,
            mail,
        ],
    )?;
    if actor.author != "owner" {
        db.execute(
            "UPDATE items SET last_event_id = ?1, others_last_event_id = ?1, mail_state = COALESCE(mail_state, 'pending') WHERE id = ?2",
            params![id, item.id],
        )?;
        item.others_last_event_id = Some(id.clone());
    } else {
        db.execute(
            "UPDATE items SET last_event_id = ?1 WHERE id = ?2",
            params![id, item.id],
        )?;
    }
    item.last_event_id = Some(id);
    Ok(())
}

fn comment_in(
    db: &Connection,
    item: &mut FlintItem,
    actor: ItemActor<'_>,
    text: &str,
    question_id: Option<&str>,
    request_id: Option<&str>,
    images: &[CommentImage],
    now: &str,
) -> Result<()> {
    if images.is_empty() {
        required("comment", text)?;
    }
    let mut answered = None;
    let is_answer = item.status == ItemStatus::NeedsYou && actor.author == "owner";
    if is_answer {
        let position = match question_id {
            Some(id) => Some(
                item.questions
                    .iter()
                    .position(|q| q.id == id)
                    .ok_or_else(|| anyhow!("Item question is no longer open: {id}"))?,
            ),
            None => (!item.questions.is_empty()).then_some(0),
        };
        answered = position.map(|index| item.questions.remove(index).id);
        item.status = ItemStatus::InProgress;
        item.waiting_note = None;
    } else if question_id.is_some() {
        bail!("Only an owner can answer an open item question");
    }
    if is_answer {
        append(
            db,
            item,
            "answered",
            actor,
            text,
            comment_metadata(answered.as_deref(), request_id, images, true),
            now,
        )?;
    }
    append(
        db,
        item,
        "comment",
        actor,
        text,
        comment_metadata(answered.as_deref(), request_id, images, is_answer),
        now,
    )
}

fn comment_metadata(
    question_id: Option<&str>,
    request_id: Option<&str>,
    images: &[CommentImage],
    answered: bool,
) -> Value {
    serde_json::json!({"questionId": question_id, "requestId": request_id, "images": images, "answered": answered})
}

fn read_item(row: &Row<'_>) -> rusqlite::Result<FlintItem> {
    Ok(FlintItem {
        id: row.get(0)?,
        number: row.get(1)?,
        version: row.get(2)?,
        title: row.get(3)?,
        description: row.get(4)?,
        done_means: row.get(5)?,
        status: parse_column(row, 6)?,
        waiting_note: row.get(7)?,
        workspace_path: row.get(8)?,
        session_id: row.get(9)?,
        questions: serde_json::from_str(&row.get::<_, String>(10)?)
            .map_err(|e| conversion(10, e))?,
        links: Vec::new(),
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
        last_event_id: row.get(13)?,
        owner: parse_optional_json(row, 14)?,
        made_by: parse_optional_json(row, 15)?,
        origin: parse_optional_json(row, 16)?,
        close_note: row.get(17)?,
        waiting_at: row.get(18)?,
        waiting_ask_event_id: row.get(19)?,
        others_last_event_id: row.get(20)?,
        snoozed_until: row.get(21)?,
        mail_state: row.get(22)?,
    })
}

fn read_event(row: &Row<'_>) -> rusqlite::Result<ItemEvent> {
    Ok(ItemEvent {
        id: row.get(0)?,
        item_id: row.get(1)?,
        seq: row.get(2)?,
        kind: row.get(3)?,
        author: row.get(4)?,
        body: row.get(5)?,
        metadata: parse_optional_json(row, 6)?,
        created_at: row.get(7)?,
        actor: parse_optional_json(row, 8)?,
        action: row.get(9)?,
        mail: row.get(10)?,
    })
}

fn actor_value(actor: ItemActor<'_>) -> Value {
    match actor.session_id {
        Some(session_id) => serde_json::json!({
            "kind": actor.author,
            "sessionId": session_id,
        }),
        None => serde_json::json!({
            "kind": actor.author,
        }),
    }
}

fn encode_optional_json(value: &Option<Value>) -> Result<Option<String>> {
    value
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(Into::into)
}

fn parse_optional_json(row: &Row<'_>, column: usize) -> rusqlite::Result<Option<Value>> {
    row.get::<_, Option<String>>(column)?
        .map(|json| serde_json::from_str(&json))
        .transpose()
        .map_err(|e| conversion(column, e))
}

fn parse_column<T: std::str::FromStr<Err = anyhow::Error>>(
    row: &Row<'_>,
    column: usize,
) -> rusqlite::Result<T> {
    row.get::<_, String>(column)?
        .parse()
        .map_err(|e: anyhow::Error| {
            rusqlite::Error::FromSqlConversionFailure(
                column,
                rusqlite::types::Type::Text,
                e.into_boxed_dyn_error(),
            )
        })
}

fn conversion(column: usize, e: impl std::error::Error + Send + Sync + 'static) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(column, rusqlite::types::Type::Text, Box::new(e))
}

fn collect<T>(rows: impl Iterator<Item = rusqlite::Result<T>>) -> Result<Vec<T>> {
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn required(field: &str, value: &str) -> Result<()> {
    if value.trim().is_empty() {
        bail!("{field} cannot be empty");
    }
    Ok(())
}

fn nonempty(value: String) -> Option<String> {
    (!value.trim().is_empty()).then_some(value)
}

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

fn now() -> String {
    Utc::now().to_rfc3339()
}

#[cfg(test)]
mod tests;

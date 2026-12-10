//! Physical schema owner for the durable Agent coordination database.
//!
//! Runtime coordination and offline legacy import both open this database, but
//! neither should carry a private copy of its versioning and repair rules.

use crate::storage_error::{StorageError as OpenBitFunError, StorageResult as OpenBitFunResult};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior};

pub const COORDINATION_SCHEMA_VERSION: i64 = 2;

pub fn initialize_coordination_schema(connection: &Connection) -> OpenBitFunResult<()> {
    loop {
        // Runtime and offline import can open the same file. Decide which step
        // to run only after acquiring its write lock, including on a retry.
        let tx = Transaction::new_unchecked(connection, TransactionBehavior::Immediate)
            .map_err(db_error)?;
        let version: i64 = tx
            .query_row("PRAGMA main.user_version", [], |row| row.get(0))
            .map_err(db_error)?;
        let target = match version {
            0 => 1,
            1 | 2 => 2,
            v if v > COORDINATION_SCHEMA_VERSION => {
                return Err(OpenBitFunError::service(format!(
                    "Agent coordination database schema {v} is newer than supported schema {COORDINATION_SCHEMA_VERSION}"
                )));
            }
            v => {
                return Err(OpenBitFunError::service(format!(
                    "Invalid agent coordination schema version {v}"
                )))
            }
        };

        // Old initializers committed individual DDL statements. Neither a
        // current stamp nor an existing table/index name proves the shape.
        ensure_v1(&tx)?;
        if target == 2 {
            ensure_v2(&tx)?;
        }
        if version != target {
            tx.pragma_update(None, "user_version", target)
                .map_err(db_error)?;
        }
        tx.commit().map_err(db_error)?;
        if target == COORDINATION_SCHEMA_VERSION {
            return Ok(());
        }
    }
}

fn ensure_v1(tx: &Transaction<'_>) -> OpenBitFunResult<()> {
    ensure_table(
        tx,
        "coordination_sessions",
        &[
            ("parent_session_id", "TEXT", "PRIMARY KEY"),
            ("next_auto_agent_seq", "INTEGER", "NOT NULL DEFAULT 1"),
            ("updated_at_ms", "INTEGER", "NOT NULL"),
        ],
        &[],
        &[],
    )?;
    ensure_table(
        tx,
        "agents",
        &[
            ("agent_pk", "INTEGER", "PRIMARY KEY AUTOINCREMENT"),
            ("parent_session_id", "TEXT", "NOT NULL"),
            ("agent_id", "TEXT", "NOT NULL"),
            ("child_session_id", "TEXT", ""),
            ("next_bg_seq", "INTEGER", "NOT NULL DEFAULT 1"),
            (
                "state",
                "TEXT",
                "NOT NULL CHECK (state IN ('active', 'historical'))",
            ),
            ("created_at_ms", "INTEGER", "NOT NULL"),
        ],
        &[
            &["parent_session_id", "agent_id"],
            &["parent_session_id", "child_session_id"],
        ],
        &[],
    )?;
    const STATUS: &str = "NOT NULL CHECK (status IN (
        'running', 'completed', 'partial_timeout', 'failed', 'cancelled', 'interrupted'))";
    ensure_table(
        tx,
        "background_tasks",
        &[
            ("task_pk", "INTEGER", "PRIMARY KEY AUTOINCREMENT"),
            ("parent_session_id", "TEXT", "NOT NULL"),
            (
                "agent_pk",
                "INTEGER",
                "NOT NULL REFERENCES agents(agent_pk) ON DELETE CASCADE",
            ),
            ("bg_task_id", "TEXT", "NOT NULL"),
            ("bg_ordinal", "INTEGER", "NOT NULL"),
            ("parent_dialog_turn_id", "TEXT", "NOT NULL"),
            ("parent_tool_call_id", "TEXT", "NOT NULL"),
            ("child_dialog_turn_id", "TEXT", "NOT NULL"),
            ("status", "TEXT", STATUS),
            ("error_code", "TEXT", ""),
            ("error_message", "TEXT", ""),
            ("execution_owner_token", "TEXT", "NOT NULL"),
            ("created_at_ms", "INTEGER", "NOT NULL"),
            ("terminal_at_ms", "INTEGER", ""),
            ("delivered_at_ms", "INTEGER", ""),
            ("delivered_parent_dialog_turn_id", "TEXT", ""),
        ],
        &[
            &["parent_session_id", "bg_task_id"],
            &["agent_pk", "bg_ordinal"],
        ],
        &[
            (
                "idx_background_tasks_wait",
                &["parent_session_id", "delivered_at_ms", "status", "task_pk"],
            ),
            (
                "idx_background_tasks_parent_turn",
                &["parent_session_id", "parent_dialog_turn_id"],
            ),
        ],
    )
}

fn ensure_v2(tx: &Transaction<'_>) -> OpenBitFunResult<()> {
    ensure_table(
        tx,
        "swarm_trees",
        &[
            ("root_session_id", "TEXT", "PRIMARY KEY"),
            ("created_at_ms", "INTEGER", "NOT NULL"),
        ],
        &[],
        &[],
    )?;
    ensure_table(
        tx,
        "swarm_nodes",
        &[
            ("session_id", "TEXT", "PRIMARY KEY"),
            (
                "root_session_id",
                "TEXT",
                "NOT NULL REFERENCES swarm_trees(root_session_id) ON DELETE CASCADE",
            ),
            ("parent_session_id", "TEXT", ""),
            ("agent_type", "TEXT", "NOT NULL"),
            ("depth", "INTEGER", "NOT NULL"),
            ("created_at_ms", "INTEGER", "NOT NULL"),
        ],
        &[],
        &[
            ("idx_swarm_nodes_root", &["root_session_id"]),
            ("idx_swarm_nodes_parent", &["parent_session_id"]),
        ],
    )
}

// Identifiers and declarations passed to the DDL helpers are schema literals,
// never names supplied by a caller or read from a legacy database.
fn ensure_table(
    tx: &Transaction<'_>,
    table: &str,
    columns: &[(&str, &str, &str)],
    unique_keys: &[&[&str]],
    indexes: &[(&str, &[&str])],
) -> OpenBitFunResult<()> {
    let kind: Option<String> = tx
        .query_row(
            "SELECT type FROM pragma_table_list(?1) WHERE schema = 'main'",
            [table],
            |row| row.get(0),
        )
        .optional()
        .map_err(db_error)?;
    match kind.as_deref() {
        None => {
            let mut declarations: Vec<_> = columns
                .iter()
                .map(|(name, ty, rules)| format!("{name} {ty} {rules}"))
                .collect();
            declarations.extend(
                unique_keys
                    .iter()
                    .map(|key| format!("UNIQUE({})", key.join(", "))),
            );
            tx.execute_batch(&format!(
                "CREATE TABLE main.{table} ({})",
                declarations.join(", ")
            ))
            .map_err(db_error)?;
        }
        Some("table") => ensure_columns(tx, table, columns)?,
        Some(other) => {
            return Err(OpenBitFunError::service(format!(
                "Expected agent coordination table {table}, found {other}"
            )))
        }
    }

    for &(name, key) in indexes {
        ensure_index(tx, table, Some(name), key).map_err(db_error)?;
    }
    if kind.is_some() {
        // Existing tables need not have been created with our UNIQUE clauses.
        // Restore their keys without replacing rows (duplicates fail the step).
        for &key in unique_keys {
            ensure_index(tx, table, None, key).map_err(db_error)?;
        }
    }
    Ok(())
}

fn ensure_columns(
    tx: &Transaction<'_>,
    table: &str,
    columns: &[(&str, &str, &str)],
) -> OpenBitFunResult<()> {
    let mut stmt = tx
        .prepare("SELECT lower(name), type, pk FROM pragma_table_info(?1, 'main')")
        .map_err(db_error)?;
    let actual = stmt
        .query_map([table], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(db_error)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(db_error)?;
    if actual.iter().any(|(_, _, pk)| *pk > 1) {
        return Err(OpenBitFunError::service(format!(
            "Incompatible composite primary key on agent coordination table {table}"
        )));
    }
    for &(name, ty, rules) in columns {
        if let Some((_, actual_ty, pk)) = actual.iter().find(|(column, _, _)| column == name) {
            if !actual_ty.eq_ignore_ascii_case(ty) || (*pk != 0) != rules.starts_with("PRIMARY KEY")
            {
                return Err(OpenBitFunError::service(format!(
                    "Incompatible agent coordination column {table}.{name} (type {actual_ty}, primary key position {pk})"
                )));
            }
            continue;
        }
        // A missing nullable field (in particular v1/v2 task delivery) can
        // represent unknown history as NULL. Never guess a required historical
        // fact, even if *new* records would have a default sequence of one.
        if !rules.is_empty()
            && tx
                .query_row(
                    &format!("SELECT EXISTS(SELECT 1 FROM main.{table})"),
                    [],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(db_error)?
        {
            return Err(OpenBitFunError::service(format!(
                "Cannot restore missing agent coordination column {table}.{name} for existing rows"
            )));
        }
        tx.execute_batch(&format!(
            "ALTER TABLE main.{table} ADD COLUMN {name} {ty} {rules}"
        ))
        .map_err(db_error)?;
    }
    Ok(())
}

// None identifies a UNIQUE constraint by its key, not by SQLite's autoindex
// name. Named lookup indexes, on the other hand, must belong to this table.
fn ensure_index(
    tx: &Transaction<'_>,
    table: &str,
    index: Option<&str>,
    columns: &[&str],
) -> rusqlite::Result<()> {
    let mut candidates = std::collections::BTreeMap::<String, Vec<Option<String>>>::new();
    {
        let mut stmt = tx.prepare(
            r#"
            SELECT i.name,
                   CASE WHEN i."unique" = (?2 IS NULL) AND NOT i.partial AND NOT x."desc"
                             AND x.coll = 'BINARY' COLLATE NOCASE THEN lower(x.name) END
            FROM pragma_index_list(?1, 'main') i JOIN pragma_index_xinfo(i.name, 'main') x ON x.key
            WHERE i.name = ?2 COLLATE NOCASE OR (?2 IS NULL AND i."unique")
            ORDER BY i.name, x.seqno
        "#,
        )?;
        let mut rows = stmt.query(rusqlite::params![table, index])?;
        while let Some(row) = rows.next()? {
            candidates.entry(row.get(0)?).or_default().push(row.get(1)?);
        }
    }
    if candidates.values().any(|keys| {
        keys.iter()
            .map(Option::as_deref)
            .eq(columns.iter().copied().map(Some))
    }) {
        return Ok(());
    }

    let (qualifier, name) = if let Some(name) = index {
        // A name collision on another table must roll back the step, not
        // drop someone else's index. Only our expected table was inspected.
        if !candidates.is_empty() {
            tx.execute_batch(&format!("DROP INDEX main.{name}"))?;
        }
        ("", name.to_owned())
    } else {
        (
            "UNIQUE ",
            format!("idx_{table}_{}_unique", columns.join("_")),
        )
    };
    let keys = columns
        .iter()
        .map(|name| format!("{name} COLLATE BINARY"))
        .collect::<Vec<_>>();
    tx.execute_batch(&format!(
        "CREATE {qualifier}INDEX main.{name} ON {table}({})",
        keys.join(", ")
    ))
}

pub fn coordination_table_has_column(
    connection: &Connection,
    table: &str,
    expected_column: &str,
) -> OpenBitFunResult<bool> {
    connection
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2)",
            [table, expected_column],
            |row| row.get(0),
        )
        .map_err(db_error)
}

pub fn validate_coordination_agent_id(agent_id: &str) -> OpenBitFunResult<()> {
    let valid = !agent_id.is_empty()
        && agent_id.len() <= 32
        && agent_id
            .bytes()
            .enumerate()
            .all(|(index, byte)| match byte {
                b'a'..=b'z' => true,
                b'0'..=b'9' | b'_' | b'-' => index > 0,
                _ => false,
            });
    if valid {
        Ok(())
    } else {
        Err(OpenBitFunError::tool(
            "agent_id must match [a-z][a-z0-9_-]{0,31}".to_string(),
        ))
    }
}

fn db_error(error: rusqlite::Error) -> OpenBitFunError {
    OpenBitFunError::io(format!("Agent coordination database error: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scalar<T: rusqlite::types::FromSql>(db: &Connection, sql: &str) -> T {
        db.query_row(sql, [], |row| row.get(0)).unwrap()
    }

    const PARTIAL_V1: &str = "
        CREATE TABLE coordination_sessions (
            parent_session_id TEXT PRIMARY KEY, next_auto_agent_seq INTEGER NOT NULL DEFAULT 1,
            updated_at_ms INTEGER NOT NULL, legacy_note TEXT
        );
        INSERT INTO coordination_sessions VALUES ('parent', 37, 123, 'keep');
        CREATE INDEX legacy_notes ON coordination_sessions(legacy_note);
    ";

    #[test]
    fn concurrent_openers_resume_unstamped_v1_without_replacing_rows() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("coordination.sqlite");
        let first = Connection::open(&path).unwrap();
        let second = Connection::open(&path).unwrap();
        first.execute_batch(PARTIAL_V1).unwrap();

        let gate = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let gate = &gate;
            scope.spawn(move || {
                gate.wait();
                crate::sqlite_open::configure_wal(&first).unwrap();
                initialize_coordination_schema(&first).unwrap();
            });
            gate.wait();
            crate::sqlite_open::configure_wal(&second).unwrap();
            initialize_coordination_schema(&second).unwrap();
        });

        assert_eq!(scalar::<i64>(&second, "PRAGMA user_version"), 2);
        assert_eq!(
            scalar::<i64>(
                &second,
                "SELECT count(*) FROM coordination_sessions
            WHERE parent_session_id='parent' AND next_auto_agent_seq=37 AND updated_at_ms=123
            AND legacy_note='keep'"
            ),
            1
        );
        assert_eq!(scalar::<i64>(&second, "SELECT count(*) FROM sqlite_schema WHERE type='index'
            AND name IN ('legacy_notes', 'idx_background_tasks_wait', 'idx_background_tasks_parent_turn',
                         'idx_swarm_nodes_root', 'idx_swarm_nodes_parent')"), 5);
    }

    #[test]
    fn failed_commit_does_not_leave_v1_tables_or_advance_version() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("coordination.sqlite");
        let db = Connection::open(&path).unwrap();
        db.execute_batch("PRAGMA journal_mode=DELETE;").unwrap();
        db.execute_batch(PARTIAL_V1).unwrap();
        db.busy_timeout(std::time::Duration::ZERO).unwrap();
        let before: i64 = scalar(&db, "PRAGMA schema_version");

        // A reader in rollback-journal mode permits BEGIN IMMEDIATE and DDL
        // but prevents COMMIT. The stamp and all new objects must roll back.
        let mut reader = Connection::open(&path).unwrap();
        let read = reader.transaction().unwrap();
        assert_eq!(
            scalar::<i64>(
                &read,
                "SELECT next_auto_agent_seq FROM coordination_sessions"
            ),
            37
        );
        let error = initialize_coordination_schema(&db).unwrap_err();
        assert!(error.to_string().contains("locked"), "{error}");
        assert!(db.is_autocommit());
        assert_eq!(scalar::<i64>(&db, "PRAGMA user_version"), 0);
        assert_eq!(scalar::<i64>(&db, "PRAGMA schema_version"), before);
        assert_eq!(
            scalar::<i64>(
                &db,
                "SELECT count(*) FROM sqlite_schema WHERE name='agents'"
            ),
            0
        );
        read.commit().unwrap();
        initialize_coordination_schema(&db).unwrap();
        assert_eq!(scalar::<i64>(&db, "PRAGMA user_version"), 2);
        assert_eq!(
            scalar::<i64>(&db, "SELECT next_auto_agent_seq FROM coordination_sessions"),
            37
        );
    }

    #[test]
    fn partial_swarm_repair_rolls_back_then_retries_without_resetting_history() {
        for stamp in [1, 2] {
            let db = Connection::open_in_memory().unwrap();
            db.execute_batch("
                CREATE TABLE swarm_trees (root_session_id TEXT PRIMARY KEY, created_at_ms INTEGER NOT NULL);
                INSERT INTO swarm_trees VALUES ('root', 123);
                CREATE TABLE swarm_nodes (session_id TEXT PRIMARY KEY, root_session_id TEXT NOT NULL,
                    agent_type TEXT NOT NULL, depth INTEGER NOT NULL, created_at_ms INTEGER NOT NULL);
                INSERT INTO swarm_nodes VALUES ('root', 'root', 'Ultra', 0, 456);
                CREATE UNIQUE INDEX idx_swarm_nodes_root ON swarm_nodes(root_session_id DESC) WHERE depth=0;
                CREATE INDEX idx_swarm_nodes_parent ON swarm_trees(created_at_ms);
            ").unwrap();
            db.pragma_update(None, "user_version", stamp).unwrap();
            let before: i64 = scalar(&db, "PRAGMA schema_version");

            // The last index is on another table. Undo even the earlier ALTER
            // and index replacement, both on upgrade and on current-stamp repair.
            let error = initialize_coordination_schema(&db).unwrap_err();
            assert!(error.to_string().contains("idx_swarm_nodes_parent"));
            assert!(db.is_autocommit());
            assert_eq!(scalar::<i64>(&db, "PRAGMA user_version"), stamp);
            assert_eq!(scalar::<i64>(&db, "PRAGMA schema_version"), before);
            assert!(
                !coordination_table_has_column(&db, "swarm_nodes", "parent_session_id").unwrap()
            );
            assert_eq!(
                scalar::<i64>(
                    &db,
                    "SELECT partial FROM pragma_index_list('swarm_nodes')
                WHERE name='idx_swarm_nodes_root'"
                ),
                1
            );
            assert_eq!(
                scalar::<i64>(&db, "SELECT created_at_ms FROM swarm_nodes"),
                456
            );

            db.execute_batch("DROP INDEX idx_swarm_nodes_parent")
                .unwrap();
            initialize_coordination_schema(&db).unwrap();
            assert_eq!(scalar::<i64>(&db, "PRAGMA user_version"), 2);
            assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM swarm_nodes JOIN swarm_trees USING(root_session_id)
                WHERE session_id='root' AND parent_session_id IS NULL AND depth=0 AND agent_type='Ultra'
                AND swarm_nodes.created_at_ms=456 AND swarm_trees.created_at_ms=123"), 1);
            assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM pragma_index_list('swarm_nodes')
                WHERE name IN ('idx_swarm_nodes_root','idx_swarm_nodes_parent') AND NOT [unique] AND NOT partial"), 2);
            assert_eq!(
                scalar::<String>(
                    &db,
                    "SELECT name FROM pragma_index_xinfo('idx_swarm_nodes_root')
                WHERE key AND NOT [desc]"
                ),
                "root_session_id"
            );
            assert_eq!(
                scalar::<String>(
                    &db,
                    "SELECT name FROM pragma_index_info('idx_swarm_nodes_parent')"
                ),
                "parent_session_id"
            );

            let repaired: i64 = scalar(&db, "PRAGMA schema_version");
            initialize_coordination_schema(&db).unwrap();
            assert_eq!(scalar::<i64>(&db, "PRAGMA schema_version"), repaired);
        }
    }

    #[test]
    fn stamped_v2_repairs_delivery_fields_without_resetting_tasks() {
        let db = Connection::open_in_memory().unwrap();
        initialize_coordination_schema(&db).unwrap();
        db.execute_batch("
            INSERT INTO agents(agent_pk,parent_session_id,agent_id,state,created_at_ms)
                VALUES(19,'parent','agent','active',100);
            INSERT INTO background_tasks(task_pk,parent_session_id,agent_pk,bg_task_id,
                bg_ordinal,parent_dialog_turn_id,parent_tool_call_id,child_dialog_turn_id,
                status,execution_owner_token,created_at_ms)
                VALUES(27,'parent',19,'agent_bg3',3,'p','tool','c','completed','owner',200);
            DROP INDEX idx_background_tasks_wait;
            ALTER TABLE background_tasks DROP COLUMN delivered_at_ms;
            ALTER TABLE background_tasks DROP COLUMN delivered_parent_dialog_turn_id;
            CREATE INDEX idx_background_tasks_wait ON background_tasks(status);
        ").unwrap();
        assert_eq!(scalar::<i64>(&db, "PRAGMA user_version"), 2);
        initialize_coordination_schema(&db).unwrap();
        assert_eq!(db.execute("UPDATE background_tasks SET delivered_at_ms=300,
            delivered_parent_dialog_turn_id='delivered' WHERE task_pk=27 AND agent_pk=19
            AND bg_task_id='agent_bg3' AND bg_ordinal=3 AND execution_owner_token='owner'
            AND created_at_ms=200 AND status='completed' AND delivered_at_ms IS NULL", []).unwrap(), 1);
        initialize_coordination_schema(&db).unwrap();
        assert_eq!(scalar::<i64>(&db, "SELECT delivered_at_ms FROM background_tasks"), 300);
        assert_eq!(scalar::<String>(&db, "SELECT group_concat(name, ',') FROM (
            SELECT name FROM pragma_index_info('idx_background_tasks_wait') ORDER BY seqno)"),
            "parent_session_id,delivered_at_ms,status,task_pk");
    }

    #[test]
    fn missing_unique_key_never_discards_conflicting_legacy_agents() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE agents (
            agent_pk INTEGER PRIMARY KEY, parent_session_id TEXT NOT NULL, agent_id TEXT NOT NULL,
            child_session_id TEXT, next_bg_seq INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL,
            created_at_ms INTEGER NOT NULL);
            INSERT INTO agents VALUES (7, 'parent', 'helper', 'one', 5, 'active', 12),
                                      (8, 'parent', 'helper', 'two', 3, 'historical', 25);",
        )
        .unwrap();
        let error = initialize_coordination_schema(&db).unwrap_err();
        assert!(
            error.to_string().contains("UNIQUE constraint failed"),
            "{error}"
        );
        assert_eq!(scalar::<i64>(&db, "PRAGMA user_version"), 0);
        assert_eq!(
            scalar::<i64>(
                &db,
                "SELECT count(*) FROM agents WHERE
            (agent_pk=7 AND child_session_id='one' AND next_bg_seq=5)
            OR (agent_pk=8 AND child_session_id='two' AND next_bg_seq=3)"
            ),
            2
        );

        // Once the fixture's ambiguity is resolved, restore the physical key.
        db.execute("UPDATE agents SET agent_id='reviewer' WHERE agent_pk=8", [])
            .unwrap();
        initialize_coordination_schema(&db).unwrap();
        assert!(db
            .execute("UPDATE agents SET agent_id='helper' WHERE agent_pk=8", [])
            .is_err());
        assert_eq!(scalar::<i64>(&db, "SELECT count(*) FROM agents"), 2);
    }

    #[test]
    fn missing_sequence_on_populated_table_is_not_reset_to_one() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch("CREATE TABLE coordination_sessions (parent_session_id TEXT PRIMARY KEY, updated_at_ms INTEGER);
            INSERT INTO coordination_sessions VALUES ('parent', 75);
            PRAGMA user_version=1;").unwrap();
        let error = initialize_coordination_schema(&db).unwrap_err();
        assert!(error
            .to_string()
            .contains("coordination_sessions.next_auto_agent_seq"));
        assert_eq!(scalar::<i64>(&db, "PRAGMA user_version"), 1);
        assert_eq!(
            scalar::<i64>(
                &db,
                "SELECT updated_at_ms FROM coordination_sessions WHERE parent_session_id='parent'"
            ),
            75
        );
        assert!(!coordination_table_has_column(
            &db,
            "coordination_sessions",
            "next_auto_agent_seq"
        )
        .unwrap());
    }

    #[test]
    fn writer_lock_precedes_version_check_and_newer_schema_is_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("coordination.sqlite");
        let mut writer = Connection::open(&path).unwrap();
        writer.execute_batch("PRAGMA user_version=3;").unwrap();
        let opener = Connection::open(&path).unwrap();
        opener.busy_timeout(std::time::Duration::ZERO).unwrap();
        let tx = writer
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        tx.pragma_update(None, "user_version", 4).unwrap();

        // The old version (3) is still readable, but not a migration decision.
        assert_eq!(scalar::<i64>(&opener, "PRAGMA user_version"), 3);
        let error = initialize_coordination_schema(&opener).unwrap_err();
        assert!(error.to_string().contains("locked"), "{error}");
        tx.commit().unwrap();
        let error = initialize_coordination_schema(&opener).unwrap_err();
        assert!(error.to_string().contains("schema 4 is newer"), "{error}");
        assert_eq!(scalar::<i64>(&opener, "PRAGMA user_version"), 4);
        assert_eq!(
            scalar::<i64>(&opener, "SELECT count(*) FROM sqlite_schema"),
            0
        );
    }
}

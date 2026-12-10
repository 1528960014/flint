//! Connection setup shared by stores which migrate their local SQLite file on first open.

use rusqlite::{Connection, ErrorCode};
use std::time::{Duration, Instant};

/// Configure the connection before taking a migration transaction. Two fresh
/// connections can both take shared locks to read the old journal mode. SQLite
/// may return BUSY immediately rather than call its busy handler to upgrade
/// either lock. Retry the pragma outside any transaction, not the migration.
pub fn configure_wal(connection: &Connection) -> rusqlite::Result<()> {
    const TIMEOUT: Duration = Duration::from_secs(5);
    connection.busy_timeout(TIMEOUT)?;
    let start = Instant::now();
    loop {
        match connection.execute_batch("PRAGMA journal_mode = WAL;") {
            Err(e)
                if e.sqlite_error_code() == Some(ErrorCode::DatabaseBusy)
                    && start.elapsed() < TIMEOUT =>
            {
                std::thread::sleep(Duration::from_millis(15));
            }
            result => {
                result?;
                break;
            }
        }
    }
    connection.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")
}

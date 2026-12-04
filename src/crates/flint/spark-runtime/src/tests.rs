use super::bundle::{
    SparkBundleError, SparkBundleExportRequest, SparkBundleExporter, SparkBundleImporter,
    SparkBundleIssueCode,
};
use super::flint_bus::{FlintBusCapability, FlintBusError, FlintBusPermissionChecker};
use super::snapshots::{SparkSnapshotLimits, SparkSnapshotStore};
use super::spark_db::{SparkDbManager, SparkSqlValue};
use super::types::SparkPermission;
use std::fs;
use tempfile::TempDir;

fn db_manager() -> (TempDir, SparkDbManager) {
    let temp = TempDir::new().expect("temp dir");
    let manager = SparkDbManager::new(temp.path().join("sparks"));
    (temp, manager)
}

#[test]
fn database_crud_isolation_and_policy() {
    let (_temp, manager) = db_manager();
    manager
        .execute(
            "alpha",
            "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
            &[],
        )
        .expect("create table");
    manager
        .execute(
            "alpha",
            "INSERT INTO notes (body) VALUES (?)",
            &[SparkSqlValue::Text("first".to_string())],
        )
        .expect("insert note");
    let result = manager
        .query("alpha", "SELECT id, body FROM notes ORDER BY id", &[])
        .expect("select notes");
    assert_eq!(result.columns, vec!["id", "body"]);
    assert_eq!(result.rows.len(), 1);
    assert_eq!(result.rows[0][1], SparkSqlValue::Text("first".to_string()));
    assert!(!result.truncated);

    manager
        .execute(
            "beta",
            "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)",
            &[],
        )
        .expect("create beta table");
    let beta = manager
        .query("beta", "SELECT count(*) FROM notes", &[])
        .expect("count beta");
    assert_eq!(beta.rows[0][0], SparkSqlValue::Integer(0));

    let literal = manager.execute(
        "alpha",
        "INSERT INTO notes (body) VALUES ('not parameterized')",
        &[],
    );
    assert!(matches!(
        literal,
        Err(super::spark_db::SparkDbError::SqlPolicy(_))
    ));
    let stacked = manager.execute("alpha", "SELECT 1; DROP TABLE notes", &[]);
    assert!(matches!(
        stacked,
        Err(super::spark_db::SparkDbError::SqlPolicy(_))
    ));
    let pragma = manager.query("alpha", "PRAGMA table_info(notes)", &[]);
    assert!(matches!(
        pragma,
        Err(super::spark_db::SparkDbError::SqlPolicy(_))
    ));
    assert!(manager.database_path("../escape").is_err());
}

#[test]
fn database_transactions_commit_and_rollback() {
    let (_temp, manager) = db_manager();
    manager
        .execute("tx", "CREATE TABLE values_ (value INTEGER NOT NULL)", &[])
        .expect("create table");
    manager
        .transaction("tx", |transaction| {
            transaction.execute(
                "INSERT INTO values_ (value) VALUES (?)",
                &[SparkSqlValue::Integer(1)],
            )?;
            transaction.execute(
                "INSERT INTO values_ (value) VALUES (?)",
                &[SparkSqlValue::Integer(2)],
            )?;
            Ok(())
        })
        .expect("commit transaction");
    let count = manager
        .query("tx", "SELECT count(*) FROM values_", &[])
        .expect("count");
    assert_eq!(count.rows[0][0], SparkSqlValue::Integer(2));

    let failure: Result<(), _> = manager.transaction("tx", |transaction| {
        transaction.execute(
            "INSERT INTO values_ (value) VALUES (?)",
            &[SparkSqlValue::Integer(3)],
        )?;
        Err(super::spark_db::SparkDbError::SqlPolicy(
            "intentional".to_string(),
        ))
    });
    assert!(failure.is_err());
    let count = manager
        .query("tx", "SELECT count(*) FROM values_", &[])
        .expect("count after rollback");
    assert_eq!(count.rows[0][0], SparkSqlValue::Integer(2));
}

#[test]
fn snapshots_strip_user_data_dedupe_and_restore() {
    let temp = TempDir::new().expect("temp dir");
    let sparks = temp.path().join("sparks");
    let source = sparks.join("demo").join("src");
    fs::create_dir_all(&source).expect("source dir");
    fs::write(source.join("index.js"), "export const value = 1;").expect("index");
    fs::write(source.join("new.js"), "export const added = true;").expect("new");
    fs::create_dir_all(sparks.join("demo").join("data")).expect("data dir");
    fs::write(sparks.join("demo").join("data").join("secret.json"), "{}").expect("secret");
    fs::write(sparks.join("demo").join(".env"), "TOKEN=nope").expect("env");
    fs::write(sparks.join("demo").join("spark.db"), "db").expect("db");

    let store = SparkSnapshotStore::with_limits(
        sparks.clone(),
        SparkSnapshotLimits {
            max_files: 16,
            max_file_bytes: 1024,
            max_total_bytes: 4096,
        },
    );
    let first = store
        .capture("demo", &sparks.join("demo"), "manual")
        .expect("capture");
    let paths: Vec<&str> = first.files.iter().map(|file| file.path.as_str()).collect();
    assert!(paths.contains(&"src/index.js"));
    assert!(paths.contains(&"src/new.js"));
    assert!(!paths.iter().any(|path| path.contains("secret")));
    assert!(!paths.iter().any(|path| path.contains(".env")));
    assert!(!paths.iter().any(|path| path.contains("spark.db")));

    let duplicate = store
        .capture("demo", &sparks.join("demo"), "manual")
        .expect("dedupe");
    assert_eq!(duplicate.version_id, first.version_id);

    fs::write(source.join("index.js"), "export const value = 2;").expect("modify");
    fs::remove_file(source.join("new.js")).expect("remove");
    fs::write(source.join("after.js"), "export const after = true;").expect("after");
    let second = store
        .capture("demo", &sparks.join("demo"), "edit")
        .expect("second capture");
    assert_ne!(second.version_id, first.version_id);

    let rollback = store
        .rollback("demo", &first.version_id, &sparks.join("demo"))
        .expect("rollback");
    assert_eq!(rollback.target_version_id, first.version_id);
    assert_ne!(rollback.safety_version_id, first.version_id);
    assert_eq!(
        fs::read_to_string(source.join("index.js")).expect("read index"),
        "export const value = 1;"
    );
    assert!(source.join("new.js").is_file());
    assert!(!source.join("after.js").exists());
    assert_eq!(
        fs::read_to_string(sparks.join("demo").join("data").join("secret.json"))
            .expect("secret preserved"),
        "{}"
    );
    assert_eq!(
        fs::read_to_string(sparks.join("demo").join(".env")).expect("env preserved"),
        "TOKEN=nope"
    );
    assert!(store.list("demo").expect("list").len() >= 2);
}

fn write_bundle(path: &std::path::Path, entries: &[(&str, &[u8], u32)]) {
    use std::io::Write;
    let file = fs::File::create(path).expect("create zip");
    let mut archive = zip::ZipWriter::new(file);
    for (name, bytes, mode) in entries {
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored)
            .unix_permissions(*mode);
        archive.start_file(*name, options).expect("start file");
        archive.write_all(bytes).expect("write file");
    }
    archive.finish().expect("finish zip");
}

fn bundle_manifest(permissions: &str) -> String {
    format!(
        r#"{{"formatVersion":1,"kind":"flint-spark","id":"demo","name":"Demo","version":"1.0.0","entry":"index.html","permissions":{permissions}}}"#
    )
}

#[test]
fn bundle_export_strips_user_data_and_import_requires_permissions() {
    let temp = TempDir::new().expect("temp dir");
    let source = temp.path().join("source");
    fs::create_dir_all(source.join("data")).expect("data");
    fs::write(source.join("index.html"), "<!doctype html>").expect("index");
    fs::write(source.join("app.js"), "console.log('app');").expect("app");
    fs::write(source.join("data").join("user.json"), "{}").expect("user");
    fs::write(source.join(".env"), "SECRET=1").expect("env");
    fs::write(source.join("spark.db"), "db").expect("db");

    let archive = temp.path().join("demo.spark");
    let exporter = SparkBundleExporter::default();
    let exported = exporter
        .export(&SparkBundleExportRequest {
            spark_id: "demo".to_string(),
            source_dir: source.clone(),
            archive_path: archive.clone(),
            name: "Demo".to_string(),
            version: "1.0.0".to_string(),
            description: None,
            icon: None,
            entry: "index.html".to_string(),
            permissions: vec![SparkPermission::Fs],
            metadata: Default::default(),
            source_revision: None,
        })
        .expect("export");
    assert_eq!(exported.file_count, 2);
    assert!(!exported.stripped_paths.is_empty());

    let importer = SparkBundleImporter::default();
    let review = importer.inspect(&archive).expect("inspect");
    assert!(review.requires_permission_approval);
    assert!(review
        .files
        .iter()
        .all(|file| file.path != "data/user.json"));
    let install = temp.path().join("installed");
    let denied = importer.import(&review, &install, &[]);
    assert!(matches!(
        denied,
        Err(SparkBundleError::PermissionNotApproved { .. })
    ));
    assert!(!install.exists());
    let installed = importer
        .import(&review, &install, &[SparkPermission::Fs])
        .expect("import");
    assert_eq!(installed.spark_id, "demo");
    assert!(install.join("index.html").is_file());
    assert!(install.join("manifest.json").is_file());
    assert!(!install.join("data").exists());
}

#[test]
fn bundle_rejects_traversal_user_data_duplicates_and_symlinks() {
    let temp = TempDir::new().expect("temp dir");
    let importer = SparkBundleImporter::default();

    let traversal = temp.path().join("traversal.spark");
    write_bundle(
        &traversal,
        &[
            ("manifest.json", bundle_manifest("[]").as_bytes(), 0o100644),
            ("../evil.txt", b"evil", 0o100644),
        ],
    );
    let error = importer.inspect(&traversal).expect_err("traversal");
    assert!(matches!(error, SparkBundleError::Validation(issues)
        if issues.iter().any(|issue| issue.code == SparkBundleIssueCode::InvalidPath)));

    let user_data = temp.path().join("user-data.spark");
    write_bundle(
        &user_data,
        &[
            ("manifest.json", bundle_manifest("[]").as_bytes(), 0o100644),
            ("index.html", b"ok", 0o100644),
            ("storage.json", b"{}", 0o100644),
        ],
    );
    let error = importer.inspect(&user_data).expect_err("user data");
    assert!(matches!(error, SparkBundleError::Validation(issues)
        if issues.iter().any(|issue| issue.code == SparkBundleIssueCode::UserData)));

    let duplicate = temp.path().join("duplicate.spark");
    write_bundle(
        &duplicate,
        &[
            ("manifest.json", bundle_manifest("[]").as_bytes(), 0o100644),
            ("index.html", b"ok", 0o100644),
            ("INDEX.html", b"other", 0o100644),
        ],
    );
    let error = importer.inspect(&duplicate).expect_err("duplicate");
    assert!(matches!(error, SparkBundleError::Validation(issues)
        if issues.iter().any(|issue| issue.code == SparkBundleIssueCode::DuplicatePath)));

    let symlink = temp.path().join("symlink.spark");
    {
        use std::io::Write;
        let file = fs::File::create(&symlink).expect("create zip");
        let mut archive = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        archive
            .start_file("manifest.json", options)
            .expect("manifest");
        archive
            .write_all(bundle_manifest("[]").as_bytes())
            .expect("manifest bytes");
        archive
            .add_symlink("link.html", "/etc/passwd", options)
            .expect("symlink");
        archive.finish().expect("finish zip");
    }
    let error = importer.inspect(&symlink).expect_err("symlink");
    assert!(matches!(error, SparkBundleError::Validation(issues)
        if issues.iter().any(|issue| issue.code == SparkBundleIssueCode::InvalidPath)));
}

#[test]
fn flint_bus_checks_canonical_and_legacy_permissions() {
    let checker = FlintBusPermissionChecker::from_declared(&[
        "spark.flint.items".to_string(),
        "spark.flint.workspace".to_string(),
    ])
    .expect("declared");
    assert!(checker.check(FlintBusCapability::ItemsRead).is_ok());
    assert!(checker.check(FlintBusCapability::ItemsWrite).is_ok());
    assert!(checker
        .check(FlintBusCapability::WorkspaceSubscribe)
        .is_ok());
    assert!(matches!(
        checker.check(FlintBusCapability::ScheduleRun),
        Err(FlintBusError::PermissionDenied { .. })
    ));
    assert!(matches!(
        FlintBusPermissionChecker::from_declared(&["unknown".to_string()]),
        Err(FlintBusError::UnknownPermission(_))
    ));
}

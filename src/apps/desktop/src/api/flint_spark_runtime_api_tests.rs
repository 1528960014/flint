use super::*;
use openbitfun_core::flint_spark_runtime::runtime_facade::SparkRuntimeFacade;

fn export_fixture(root: &Path, metadata: bool) -> PathBuf {
    let source = root.join("fixture");
    std::fs::create_dir_all(source.join("source")).unwrap();
    std::fs::write(
        source.join("source/index.html"),
        "<main>Fixture Spark</main>",
    )
    .unwrap();
    std::fs::write(source.join("compiled.html"), "<main>Stale HTML</main>").unwrap();
    if metadata {
        let meta = serde_json::json!({
            "id": "fixture", "name": "Fixture Spark", "description": "Fixture",
            "icon": "", "category": "", "version": 1, "created_at": 0, "updated_at": 0
        });
        std::fs::write(source.join("meta.json"), serde_json::to_vec(&meta).unwrap()).unwrap();
    }
    let archive_path = root.join("fixture.spark");
    SparkBundleExporter::default()
        .export(&SparkBundleExportRequest {
            spark_id: "fixture".into(),
            source_dir: source,
            archive_path: archive_path.clone(),
            name: "Fixture Spark".into(),
            version: "1.0.0".into(),
            description: None,
            icon: None,
            entry: "source/index.html".into(),
            permissions: vec![],
            metadata: BTreeMap::new(),
            source_revision: None,
        })
        .unwrap();
    archive_path
}

#[test]
fn library_rejects_bundle_that_would_not_appear_after_install() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let archive_path = export_fixture(&base, false);
    let error = inspect_library_bundle(&archive_path).unwrap_err();
    assert!(error.contains("Sparks Library") && error.contains("meta.json"));
}

#[tokio::test]
async fn imported_spark_is_listed_and_opens_using_reviewed_source() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let archive_path = export_fixture(&base, true);
    let root = base.join("library");
    let review = inspect_library_bundle(&archive_path).unwrap();
    install_library_bundle(&root, review, &[]).await.unwrap();

    let storage = SparkStorage::new(root);
    let library = SparkRuntimeFacade::new(&storage);
    let apps = library.list_metadata().await.unwrap();
    assert_eq!(
        apps.iter().map(|app| app.id.as_str()).collect::<Vec<_>>(),
        ["fixture"]
    );
    let app = library
        .load_app_ensuring_runtime_state(apps[0].id.clone())
        .await
        .unwrap();
    assert_eq!(app.runtime_profile, SparkRuntimeProfile::MarketStrict);
    assert!(app.compiled_html.contains("Fixture Spark"));
    assert!(!app.compiled_html.contains("Stale HTML"));
}

#[test]
fn bundle_path_requires_absolute_spark_without_parent_traversal() {
    let dir = tempfile::tempdir().unwrap();
    let absolute = dir.path().join("fixture.spark");
    assert_eq!(
        spark_archive_path(absolute.to_str().unwrap()).unwrap(),
        absolute
    );
    assert!(spark_archive_path("fixture.spark").is_err());
    assert!(spark_archive_path(dir.path().join("../fixture.spark").to_str().unwrap()).is_err());
    assert!(spark_archive_path(dir.path().join("fixture.zip").to_str().unwrap()).is_err());
}

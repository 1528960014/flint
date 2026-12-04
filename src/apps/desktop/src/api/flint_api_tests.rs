use super::*;
use openbitfun_core::flint_items::{ItemActor, ItemQuestion};
use serde_json::json;
use std::{fs, path::Path};

const PNG: &str =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jG6sAAAAASUVORK5CYII=";

fn fixture() -> (tempfile::TempDir, ItemStore, FlintItem) {
    let dir = tempfile::tempdir().unwrap();
    let store = ItemStore::at(dir.path().join("flint_items.db"));
    let item = store
        .create(
            CreateItem {
                title: "Prepare the release".into(),
                session_id: Some("item-session".into()),
                ..Default::default()
            },
            "owner",
        )
        .unwrap()
        .item;
    (dir, store, item)
}

#[test]
fn item_wake_routes_owner_changes_and_suppresses_only_the_receiving_actor() {
    let (_dir, store, item) = fixture();
    let key = ItemKey::Id(item.id.clone());
    let events = store.events_page(&key, None, None).unwrap().events;
    assert_eq!(wake_session(&item, &events[0]), Some("item-session"));
    let agent = ItemActor::agent(Some("item-session"));
    let same = store
        .comment(&key, agent, "Session's own update", None, None, &[])
        .unwrap();
    assert_eq!(wake_session(&item, &same), None);
    let mut other = store
        .comment(
            &key,
            ItemActor::agent(Some("other-session")),
            "Review complete",
            None,
            None,
            &[],
        )
        .unwrap();
    assert_eq!(wake_session(&item, &other), Some("item-session"));
    other.metadata =
        Some(json!({"sessionId": "explicit-recipient", "actorSessionId": "other-session"}));
    assert_eq!(wake_session(&item, &other), Some("explicit-recipient"));
    other.metadata = None;
    assert_eq!(wake_session(&item, &other), Some("item-session"));
    let updated = store
        .update(
            &key,
            UpdateItem {
                status: Some(ItemStatus::NeedsYou),
                questions: Some(vec![ItemQuestion {
                    id: "q1".into(),
                    prompt: "Which revision?".into(),
                    options: vec![],
                    ..Default::default()
                }]),
                ..Default::default()
            },
            agent,
        )
        .unwrap();
    assert_eq!(wake_session(&item, updated.events.last().unwrap()), None);
    let reply = store
        .comment(&key, "owner", "rc", Some("q1"), Some("reply-1"), &[])
        .unwrap();
    let events = store
        .events_page(&key, Some(reply.seq - 2), None)
        .unwrap()
        .events;
    let recipients: Vec<_> = events
        .iter()
        .filter_map(|event| {
            wake_session(&item, event).map(|session| (event.kind.as_str(), session))
        })
        .collect();
    assert_eq!(recipients, [("answered", "item-session")]);
}

#[test]
fn persists_comment_images_in_the_item_directory_and_reuses_them_on_retry() {
    let (dir, store, item) = fixture();
    let data_url = format!("data:image/png;base64,{PNG}");
    let request = json!({"itemId": item.id, "body": "", "requestId": "retry-id", "images": [{
        "id": "pasted", "data_url": data_url, "mime_type": "image/jpeg", "metadata": {"name": "folder/photo.exe"}
    }]});
    let post =
        |request: Value| post_comment(&store, dir.path(), serde_json::from_value(request).unwrap());
    let event = post(request.clone()).unwrap();
    let image = &event.metadata.as_ref().unwrap()["images"][0];
    let path = Path::new(image["path"].as_str().unwrap());
    let attachments = dir
        .path()
        .join("flint_items")
        .join("attachments")
        .join(&item.id);
    assert_eq!(path.parent(), Some(attachments.as_path()));
    assert_eq!(path.extension().unwrap(), "png");
    uuid::Uuid::parse_str(path.file_stem().unwrap().to_str().unwrap()).unwrap();
    assert_eq!(image["name"], "photo.exe");
    assert_eq!(image["mime"], "image/png");
    let bytes = fs::read(path).unwrap();
    assert_eq!(image["bytes"], bytes.len());
    assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(post(request).unwrap().id, event.id);
    assert_eq!(fs::read_dir(&attachments).unwrap().count(), 1);

    let source = dir.path().join("original.png");
    fs::write(&source, &bytes).unwrap();
    let copied = post(
        json!({"itemId": item.id, "body": "Stored image", "images": [{
            "id": "disk", "image_path": source, "mime_type": "image/png"
        }]}),
    )
    .unwrap();
    fs::remove_file(source).unwrap();
    let copied = copied.metadata.unwrap();
    let copied_path = Path::new(copied["images"][0]["path"].as_str().unwrap());
    assert_eq!(copied_path.parent(), Some(attachments.as_path()));
    assert_eq!(fs::read(copied_path).unwrap(), bytes);
}

#[test]
fn rejects_relative_paths_and_oversized_images_without_journaling_or_leaving_files() {
    let (dir, store, item) = fixture();
    let key = ItemKey::Id(item.id.clone());
    let post = |image: Value| {
        post_comment(
            &store,
            dir.path(),
            serde_json::from_value(json!({
                "itemId": item.id, "body": "Evidence", "images": [image]
            }))
            .unwrap(),
        )
        .unwrap_err()
        .to_string()
    };
    assert!(
        post(json!({"id":"relative", "mime_type":"image/png", "image_path":"../secret.png"}))
            .contains("absolute")
    );
    let too_large = dir.path().join("oversized.png");
    fs::File::create(&too_large)
        .unwrap()
        .set_len(attachments::MAX_IMAGE_BYTES as u64 + 1)
        .unwrap();
    assert!(
        post(json!({"id":"oversized", "mime_type":"image/png", "image_path":too_large}))
            .contains("20 MB")
    );
    let data_url = format!(
        "data:image/png;base64,{}",
        "A".repeat(attachments::MAX_IMAGE_BYTES.div_ceil(3) * 4)
    );
    assert!(
        post(json!({"id":"oversized-data", "mime_type":"image/png", "data_url":data_url}))
            .contains("20 MB")
    );
    assert_eq!(
        store.events_page(&key, Some(1), None).unwrap().next_cursor,
        None
    );
    assert!(store
        .events_page(&key, Some(1), None)
        .unwrap()
        .events
        .is_empty());
    assert_eq!(
        fs::read_dir(
            dir.path()
                .join("flint_items")
                .join("attachments")
                .join(item.id)
        )
        .unwrap()
        .count(),
        0
    );
}

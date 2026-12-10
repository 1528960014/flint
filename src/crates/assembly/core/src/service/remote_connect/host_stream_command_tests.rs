//! The host answers stream commands from its own memory; nothing here touches
//! a relay store, and retired relay-history commands get an explicit upgrade
//! message instead of an unknown-command failure.
use super::host_stream::{
    HostStreamNotifier, StreamReadRequest, HOST_CATALOG_ID, RELAY_SESSION_HISTORY_RETIRED_MESSAGE,
};
use super::remote_server::{RemoteCommand, RemoteResponse};
use super::{handle_host_stream_command, is_session_stream, start_host_stream_hub};
use std::sync::{Arc, Mutex};

struct Recorder(Mutex<Vec<(String, serde_json::Value)>>);
impl HostStreamNotifier for Recorder {
    fn notify(&self, target_device_id: &str, payload: serde_json::Value) {
        self.0
            .lock()
            .unwrap()
            .push((target_device_id.to_owned(), payload));
    }
}

fn read(stream_id: &str) -> RemoteCommand {
    RemoteCommand::ReadStream {
        request: StreamReadRequest {
            stream_id: stream_id.into(),
            subscribe: true,
            ..Default::default()
        },
    }
}

#[test]
fn stream_families_are_told_apart_by_id() {
    assert!(is_session_stream("session-1"));
    assert!(!is_session_stream(HOST_CATALOG_ID));
    assert!(!is_session_stream("terminal-abc"));
}

#[tokio::test]
async fn retired_relay_history_requests_get_an_upgrade_message() {
    let hub = start_host_stream_hub(Arc::new(Recorder(Mutex::new(Vec::new()))));
    let response = handle_host_stream_command(
        Some(&hub),
        "phone",
        &RemoteCommand::GetSessionKey {
            session_id: "s".into(),
        },
    )
    .await
    .expect("handled");
    assert_eq!(
        response,
        RemoteResponse::Error {
            message: RELAY_SESSION_HISTORY_RETIRED_MESSAGE.to_string()
        }
    );
    // Same answer when routing is offline: the message is about the protocol.
    let offline = handle_host_stream_command(
        None,
        "phone",
        &RemoteCommand::GetSessionKey {
            session_id: "s".into(),
        },
    )
    .await
    .expect("handled");
    assert_eq!(offline, response);
    hub.close();
}

#[tokio::test]
async fn non_stream_commands_are_left_to_the_regular_dispatcher() {
    let hub = start_host_stream_hub(Arc::new(Recorder(Mutex::new(Vec::new()))));
    assert!(
        handle_host_stream_command(Some(&hub), "phone", &RemoteCommand::Ping { client: None })
            .await
            .is_none()
    );
    hub.close();
}

#[tokio::test]
async fn catalog_reads_materialize_the_stream_and_later_appends_reach_the_reader() {
    let recorder = Arc::new(Recorder(Mutex::new(Vec::new())));
    let hub = start_host_stream_hub(recorder.clone());
    let page = match handle_host_stream_command(Some(&hub), "phone", &read(HOST_CATALOG_ID))
        .await
        .expect("handled")
    {
        RemoteResponse::StreamPage { page, .. } => page,
        other => panic!("unexpected response: {other:?}"),
    };
    assert_eq!(page.stream_id, HOST_CATALOG_ID);
    assert!(page.events.is_empty());
    assert!(hub.is_active(HOST_CATALOG_ID));
    hub.append(
        HOST_CATALOG_ID.into(),
        "host-catalog-changed".into(),
        serde_json::json!({"sessionsRevision": 3}),
    )
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    // The runtime catalog bridge may publish its initial revisions as well;
    // every hint targets the one subscribed device and names the stream only.
    let hints = recorder.0.lock().unwrap().clone();
    assert!(!hints.is_empty());
    for (device, payload) in &hints {
        assert_eq!(device, "phone");
        assert_eq!(payload["stream_id"], HOST_CATALOG_ID);
        assert!(payload.get("events").is_none(), "hints never carry content");
    }
    let next = match handle_host_stream_command(
        Some(&hub),
        "phone",
        &RemoteCommand::ReadStream {
            request: StreamReadRequest {
                stream_id: HOST_CATALOG_ID.into(),
                after: Some(page.cursor),
                epoch: Some(page.epoch),
                subscribe: true,
                ..Default::default()
            },
        },
    )
    .await
    .expect("handled")
    {
        RemoteResponse::StreamPage { page, .. } => page,
        other => panic!("unexpected response: {other:?}"),
    };
    assert!(next
        .events
        .iter()
        .any(|event| event.payload["sessionsRevision"] == 3));
    let unsubscribed = handle_host_stream_command(
        Some(&hub),
        "phone",
        &RemoteCommand::UnsubscribeStream {
            subscription_id: None,
            stream_id: HOST_CATALOG_ID.into(),
        },
    )
    .await
    .expect("handled");
    assert_eq!(
        unsubscribed,
        RemoteResponse::StreamUnsubscribed {
            stream_id: HOST_CATALOG_ID.into()
        }
    );
    assert_eq!(hub.subscriber_count(HOST_CATALOG_ID), 0);
    hub.close();
}

#[tokio::test]
async fn stream_reads_without_routing_are_rejected_loudly() {
    let response = handle_host_stream_command(None, "phone", &read("terminal-1"))
        .await
        .expect("handled");
    assert!(matches!(response, RemoteResponse::Error { .. }));
}

#[tokio::test]
async fn stopping_device_routing_closes_the_hub() {
    let hub = start_host_stream_hub(Arc::new(Recorder(Mutex::new(Vec::new()))));
    hub.activate("terminal-1");
    let mut closed = hub.subscribe_closed();
    hub.close();
    assert!(*closed.borrow_and_update());
    assert!(hub.active_stream_ids().is_empty());
}

#[tokio::test]
async fn scoped_readers_survive_late_cleanup_and_legacy_clients_keep_their_lease() {
    let hub = start_host_stream_hub(Arc::new(Recorder(Mutex::new(Vec::new()))));
    let command = |id: Option<&str>, cmd: &str| -> RemoteCommand {
        let mut value = serde_json::json!({"cmd":cmd,"stream_id":HOST_CATALOG_ID,"subscribe":true});
        if let Some(id) = id {
            value["subscription_id"] = id.into();
        }
        serde_json::from_value(value).unwrap()
    };
    for id in [Some("retired"), Some("current"), None] {
        let reply =
            handle_host_stream_command(Some(&hub), "controller", &command(id, "read_stream"))
                .await
                .unwrap();
        let wire = serde_json::to_value(&reply).unwrap();
        assert_eq!(wire.get("subscription_id").and_then(|id| id.as_str()), id);
        let _: RemoteResponse = serde_json::from_value(wire).unwrap();
    }
    // New clients are separate leases on one authenticated controller. Legacy
    // cleanup targets only the legacy lease, even after new readers appeared.
    for id in [Some("retired"), None, Some("retired")] {
        handle_host_stream_command(Some(&hub), "controller", &command(id, "unsubscribe_stream"))
            .await
            .unwrap();
        assert_eq!(hub.subscriber_count(HOST_CATALOG_ID), 1);
    }
    handle_host_stream_command(
        Some(&hub),
        "another-controller",
        &command(Some("current"), "unsubscribe_stream"),
    )
    .await
    .unwrap();
    assert_eq!(hub.subscriber_count(HOST_CATALOG_ID), 1);
    handle_host_stream_command(
        Some(&hub),
        "controller",
        &command(Some("current"), "unsubscribe_stream"),
    )
    .await
    .unwrap();
    assert_eq!(hub.subscriber_count(HOST_CATALOG_ID), 0);
    // The pre-upgrade payload still decodes, registers and releases normally.
    handle_host_stream_command(Some(&hub), "legacy", &command(None, "read_stream"))
        .await
        .unwrap();
    handle_host_stream_command(Some(&hub), "legacy", &command(None, "unsubscribe_stream"))
        .await
        .unwrap();
    assert_eq!(hub.subscriber_count(HOST_CATALOG_ID), 0);
}

#[test]
fn account_socket_distinguishes_online_roles_from_reconnect_ownership() {
    use super::{relay_client::ConnectionState::*, AccountSocketStatus};

    for role in [true, false] {
        for (state, online, owned) in [
            (Connected, Some(role), Some(role)),
            (Reconnecting, None, Some(role)),
            (Connecting, None, None),
            (Standby, None, None),
            (Disconnected, None, None),
        ] {
            let socket = AccountSocketStatus::from_state(state, role);
            assert_eq!(socket.connected_role(), online);
            assert_eq!(socket.owned_role(), owned);
        }
    }
}

#[tokio::test]
async fn a_cached_device_id_is_not_an_online_invitation() {
    let root = tempfile::tempdir().unwrap();
    super::session_store::with_session_store_directory_for_test(root.path().into(), async {
        let service = super::RemoteConnectService::new(Default::default()).unwrap();
        let method = super::ConnectionMethod::OpenBitFunServer;
        let url = service.prepare_relay(&method).await.unwrap();
        *service.device_relay_url.write().await = Some(url.clone());
        *service.authenticated_device_id.write().await =
            Some("0123456789abcdef0123456789abcdef".into());
        assert!(!service.device_routing_serves(&url).await);
        assert!(!service.is_device_connected().await);
        assert!(service
            .start(method)
            .await
            .unwrap_err()
            .to_string()
            .contains("not online"));
    })
    .await;
}

#[tokio::test]
async fn unwired_host_rejects_session_history_without_installing_a_reader() {
    let hub = start_host_stream_hub(Arc::new(Recorder(Mutex::new(Vec::new()))));
    let session = "session-without-history-owner";
    let unavailable = super::SESSION_HISTORY_UNAVAILABLE;
    assert_eq!(
        super::handle_host_stream_command_with_source(
            Some(&hub),
            "phone",
            &read(session),
            super::SessionHistorySource::Unavailable,
        )
        .await,
        Some(RemoteResponse::Error {
            message: unavailable.into()
        })
    );
    assert!(!hub.is_active(session));
    assert_eq!(hub.subscriber_count(session), 0);
    #[cfg(not(feature = "agent-runtime"))]
    {
        assert_eq!(
            handle_host_stream_command(Some(&hub), "phone", &read(session)).await,
            Some(RemoteResponse::Error {
                message: unavailable.into()
            })
        );
        assert_eq!(
            super::synchronize_session_records(&hub, session)
                .await
                .unwrap_err(),
            unavailable
        );
        assert_eq!(
            super::synchronize_session_record_turn(&hub, session, "turn")
                .await
                .unwrap_err(),
            unavailable
        );
    }
    assert!(matches!(
        handle_host_stream_command(Some(&hub), "phone", &read("terminal-1")).await,
        Some(RemoteResponse::StreamPage { .. })
    ));
    hub.close();
}

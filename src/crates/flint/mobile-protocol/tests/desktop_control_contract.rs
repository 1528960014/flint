//! Contract serialization & round-trip tests for `docs/mobile/desktop-control-rpc-v1.md`
//! and `docs/mobile/protocol-v1.md` edge cases.

use flint_mobile_protocol::{
    desktop_control_commands, methods, MobileGatewayConfigureParams,
    MobileGatewayCreatePairingQrParams, MobileGatewayDisconnectAllResult,
    MobileGatewayListDevicesResult, MobileGatewayRevokeDeviceParams,
    MobileGatewayRevokeDeviceResult, MobileGatewayStatus, MobileGatewayTransport,
    MobilePairingQrResult, TrustedMobileDevice, MOBILE_GATEWAY_STATUS_CHANGED_EVENT,
};

#[test]
fn desktop_control_command_and_event_names_match_contract_v1() {
    assert_eq!(
        desktop_control_commands::MOBILE_GATEWAY_STATUS,
        "mobile_gateway_status"
    );
    assert_eq!(
        desktop_control_commands::MOBILE_GATEWAY_CONFIGURE,
        "mobile_gateway_configure"
    );
    assert_eq!(
        desktop_control_commands::MOBILE_GATEWAY_CREATE_PAIRING_QR,
        "mobile_gateway_create_pairing_qr"
    );
    assert_eq!(
        desktop_control_commands::MOBILE_GATEWAY_LIST_DEVICES,
        "mobile_gateway_list_devices"
    );
    assert_eq!(
        desktop_control_commands::MOBILE_GATEWAY_REVOKE_DEVICE,
        "mobile_gateway_revoke_device"
    );
    assert_eq!(
        desktop_control_commands::MOBILE_GATEWAY_DISCONNECT_ALL,
        "mobile_gateway_disconnect_all"
    );
    assert_eq!(
        MOBILE_GATEWAY_STATUS_CHANGED_EVENT,
        "mobile-gateway://status-changed"
    );
}

#[test]
fn mobile_gateway_status_and_trusted_device_camel_case_contract() {
    let status = MobileGatewayStatus {
        enabled: true,
        lan_listening: true,
        lan_port: 18790,
        lan_urls: vec!["ws://192.0.2.10:18790/mobile/v1".to_string()],
        relay_url: Some("wss://relay.example.com/v1/tunnel".to_string()),
        relay_connected: true,
        host_id: "host_ed25519_b64u".to_string(),
        host_name: "Flint-Desktop".to_string(),
        connected_client_ids: vec!["client_1".to_string()],
        trusted_devices: vec![
            TrustedMobileDevice {
                client_id: "client_1".to_string(),
                client_name: "Pixel 9 Pro".to_string(),
                paired_at: 1_797_253_800,
                last_seen_at: 1_797_253_900,
                online: true,
                transport: Some(MobileGatewayTransport::Lan),
            },
            TrustedMobileDevice {
                client_id: "client_2".to_string(),
                client_name: "iPhone 16".to_string(),
                paired_at: 1_797_253_100,
                last_seen_at: 1_797_253_200,
                online: false,
                transport: None,
            },
        ],
        last_error: None,
    };

    let val = serde_json::to_value(&status).expect("serialize status");
    assert_eq!(val["enabled"], true);
    assert_eq!(val["lanListening"], true);
    assert_eq!(val["lanPort"], 18790);
    assert_eq!(val["lanUrls"][0], "ws://192.0.2.10:18790/mobile/v1");
    assert_eq!(val["relayUrl"], "wss://relay.example.com/v1/tunnel");
    assert_eq!(val["relayConnected"], true);
    assert_eq!(val["hostId"], "host_ed25519_b64u");
    assert_eq!(val["hostName"], "Flint-Desktop");
    assert_eq!(val["connectedClientIds"][0], "client_1");
    assert_eq!(val["trustedDevices"][0]["clientId"], "client_1");
    assert_eq!(val["trustedDevices"][0]["clientName"], "Pixel 9 Pro");
    assert_eq!(val["trustedDevices"][0]["pairedAt"], 1_797_253_800);
    assert_eq!(val["trustedDevices"][0]["lastSeenAt"], 1_797_253_900);
    assert_eq!(val["trustedDevices"][0]["online"], true);
    assert_eq!(val["trustedDevices"][0]["transport"], "lan");
    assert!(val["trustedDevices"][1]["transport"].is_null());
    assert!(val["lastError"].is_null());

    let decoded: MobileGatewayStatus = serde_json::from_value(val).expect("deserialize status");
    assert_eq!(decoded, status);

    let list_res = MobileGatewayListDevicesResult {
        devices: status.trusted_devices.clone(),
    };
    let list_val = serde_json::to_value(&list_res).expect("serialize devices list");
    assert_eq!(list_val["devices"].as_array().unwrap().len(), 2);
    let list_decoded: MobileGatewayListDevicesResult =
        serde_json::from_value(list_val).expect("deserialize devices list");
    assert_eq!(list_decoded, list_res);
}

#[test]
fn mobile_gateway_configure_double_option_and_snake_case_aliases() {
    // Omitted relayUrl => None (preserve current value)
    let omitted: MobileGatewayConfigureParams =
        serde_json::from_str(r#"{"enabled":true,"lanPort":18790}"#).expect("parse omitted");
    assert_eq!(omitted.enabled, Some(true));
    assert_eq!(omitted.lan_port, Some(18790));
    assert_eq!(omitted.relay_url, None);
    assert_eq!(omitted.host_name, None);

    // Explicit null relayUrl => Some(None) (clear configured relay)
    let cleared: MobileGatewayConfigureParams =
        serde_json::from_str(r#"{"relayUrl":null}"#).expect("parse null relayUrl");
    assert_eq!(cleared.relay_url, Some(None));

    // Explicit string relayUrl + snake_case aliases
    let snake: MobileGatewayConfigureParams = serde_json::from_str(
        r#"{"enabled":false,"lan_port":19000,"relay_url":"wss://relay.example.com/v1/tunnel","host_name":"Workstation"}"#,
    )
    .expect("parse snake_case configure");
    assert_eq!(snake.enabled, Some(false));
    assert_eq!(snake.lan_port, Some(19000));
    assert_eq!(
        snake.relay_url,
        Some(Some("wss://relay.example.com/v1/tunnel".to_string()))
    );
    assert_eq!(snake.host_name.as_deref(), Some("Workstation"));

    // Verify camelCase serialization omits unset fields
    let serialized = serde_json::to_value(&omitted).expect("serialize configure");
    assert_eq!(serialized["enabled"], true);
    assert_eq!(serialized["lanPort"], 18790);
    assert!(serialized.get("relayUrl").is_none());
    assert!(serialized.get("hostName").is_none());
}

#[test]
fn pairing_qr_revoke_and_disconnect_all_dtos_round_trip() {
    let qr_req_camel: MobileGatewayCreatePairingQrParams =
        serde_json::from_str(r#"{"ttlSecs":300,"includeRelay":true}"#).expect("camel qr req");
    let qr_req_snake: MobileGatewayCreatePairingQrParams =
        serde_json::from_str(r#"{"ttl_secs":300,"include_relay":true}"#).expect("snake qr req");
    assert_eq!(qr_req_camel, qr_req_snake);

    let qr_res = MobilePairingQrResult {
        qr_uri: "flint://pair/v1?d=abc".to_string(),
        qr_svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_string(),
        pair_token: "a".repeat(64),
        expires_at: 1_797_254_100,
        lan_urls: vec!["ws://192.0.2.10:18790/mobile/v1".to_string()],
        relay_url: None,
    };
    let qr_val = serde_json::to_value(&qr_res).expect("serialize qr res");
    assert_eq!(qr_val["qrUri"], qr_res.qr_uri);
    assert_eq!(qr_val["qrSvg"], qr_res.qr_svg);
    assert_eq!(qr_val["pairToken"].as_str().unwrap().len(), 64);
    assert_eq!(qr_val["expiresAt"], 1_797_254_100);
    assert!(qr_val["relayUrl"].is_null());
    let qr_decoded: MobilePairingQrResult =
        serde_json::from_value(qr_val).expect("deserialize qr res");
    assert_eq!(qr_decoded, qr_res);

    let revoke_camel: MobileGatewayRevokeDeviceParams =
        serde_json::from_str(r#"{"clientId":"client_1"}"#).expect("camel revoke");
    let revoke_snake: MobileGatewayRevokeDeviceParams =
        serde_json::from_str(r#"{"client_id":"client_1"}"#).expect("snake revoke");
    assert_eq!(revoke_camel, revoke_snake);

    let revoke_res: MobileGatewayRevokeDeviceResult =
        serde_json::from_str(r#"{"ok":true,"revoked":true}"#).expect("revoke result");
    assert!(revoke_res.ok && revoke_res.revoked);

    let disconnect_res: MobileGatewayDisconnectAllResult =
        serde_json::from_str(r#"{"ok":true,"disconnected":3}"#).expect("disconnect result");
    assert!(disconnect_res.ok);
    assert_eq!(disconnect_res.disconnected, 3);
}

#[test]
fn all_14_mobile_v1_method_names_match_protocol_v1_spec() {
    let expected = [
        (methods::MOBILE_HOST_STATUS, "mobile.host.status"),
        (methods::MOBILE_EVENTS_SYNC, "mobile.events.sync"),
        (methods::MOBILE_ASSISTANTS_LIST, "mobile.assistants.list"),
        (methods::MOBILE_SESSIONS_LIST, "mobile.sessions.list"),
        (methods::MOBILE_SESSION_HISTORY, "mobile.session.history"),
        (methods::MOBILE_CHAT_SEND, "mobile.chat.send"),
        (methods::MOBILE_CHAT_ABORT, "mobile.chat.abort"),
        (
            methods::MOBILE_SESSION_SUBSCRIBE,
            "mobile.session.subscribe",
        ),
        (methods::MOBILE_APPROVALS_LIST, "mobile.approvals.list"),
        (
            methods::MOBILE_APPROVALS_RESOLVE,
            "mobile.approvals.resolve",
        ),
        (methods::MOBILE_COCKPIT_OVERVIEW, "mobile.cockpit.overview"),
        (methods::MOBILE_JOB_DETAIL, "mobile.job.detail"),
        (methods::MOBILE_JOB_ACTION, "mobile.job.action"),
        (methods::MOBILE_ALERT_DISMISS, "mobile.alert.dismiss"),
    ];
    assert_eq!(expected.len(), 14);
    for (actual, spec) in expected {
        assert_eq!(actual, spec);
    }
}

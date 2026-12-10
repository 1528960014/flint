use super::*;
use serde_json::json;

#[tokio::test]
async fn token_usage_history_join_timezone_filters_and_reset_survive_restart() {
    let dir = TempTestDir::new("usage-history");
    let base = &dir.path;
    let config = Arc::new(ConfigStore::new(base.join("config/app.json")));
    let store = AiToolsStore::new(base.clone(), config.clone());
    let put = |name: &str, doc: Value| atomic_write_json(&base.join(name), &doc).unwrap();
    let row = json!({
        "timestamp":"2026-12-07T18:22:00Z", "session_id":"history",
        "input_tokens":80,"output_tokens":20,"cached_tokens":30,"cache_write_tokens":2,
        "cached_tokens_available":true,"cache_reported_input_tokens":60,
        "token_details":{"openbitfunModelRequest":{"attemptId":"attempt-a","requestedModel":"gpt-5",
           "channel":{"name":"Gateway","modelConfigId":"cfg","protocol":"responses","bindingFingerprint":"v1"}}}
    });
    let bare = json!({"timestamp":"2026-12-07T19:00:00Z","session_id":"other","effective_model_name":"m","input_tokens":8,"output_tokens":2,"is_subagent":true});
    put(
        "data/token_usage/records/2026-12-07.json",
        json!({"records":[row,{"input_tokens":"bad"},bare]}),
    );
    put(
        "token_usage/records/2026-12-07.json",
        json!({"records":[bare]}),
    );
    put(
        "data/token_usage/records/model-attempts/2026-12-07.json",
        json!({"records":[{"id":"mirror","timestamp":"2026-12-07T00:00:00Z","inputTokens":990,"outputTokens":10}]}),
    );
    put(
        "data/token_usage/records/2026-12-07.json.lock",
        json!({"records":[{"timestamp":"2026-12-07T00:00:00Z","inputTokens":900,"outputTokens":10}]}),
    );
    fs::write(
        base.join("data/token_usage/records/2026-12-06.json"),
        b"{bad",
    )
    .unwrap();
    put(
        "token_usage.json",
        json!({"version":1,"records":[{
            "id":"r1","attemptId":"attempt-a","sessionId":"history","timestamp":"2026-12-07T18:22:00Z","effectiveModelName":"gpt-5","inputTokens":80,"outputTokens":20
        }]}),
    );
    put(
        "flint-home/projects/test/sessions/history/metadata.json",
        json!({"sessionId":"history","workspaceId":"ws"}),
    );
    put(
        "data/workspace_data.json",
        json!({"workspaces":{"ws":{"id":"ws","assistantId":"a"}}}),
    );
    let mut req = json!({"timeRange":"all","granularity":"day","timeZone":"Asia/Shanghai","includeSubagent":true});
    let stats = store.get_token_usage_statistics(&req).await.unwrap();
    assert_eq!(
        (
            stats.total_requests,
            stats.total_tokens,
            stats.main_tokens,
            stats.total_sessions
        ),
        (2, 110, 100, 2)
    );
    assert_eq!(
        (
            stats.total_input_tokens,
            stats.total_output_tokens,
            stats.total_cached_tokens,
            stats.total_cache_write_tokens,
            stats.total_cache_reported_input_tokens
        ),
        (88, 22, 30, 2, 60)
    );
    assert_eq!(stats.cache_hit_rate, Some(0.5));
    assert_eq!(
        stats.trend[0].bucket.to_rfc3339(),
        "2026-12-07T16:00:00+00:00"
    );
    assert_eq!(stats.hour_of_day[2], 100);
    assert_eq!(stats.by_assistant[0].key, "a");
    assert_eq!(stats.by_assistant[0].counts.tokens, 100);
    let route = &stats.by_assistant_channel[0];
    assert_eq!(
        (
            &*route.assistant_key,
            &*route.channel_key,
            &*route.model.name
        ),
        ("a", "channel:cfg:v1", "gpt-5")
    );
    assert_eq!(route.model.counts.tokens, 100);
    assert_eq!(stats.by_channel[0].protocol.as_deref(), Some("responses"));
    assert_eq!(
        stats.by_channel[0].models[0].provider_name.as_deref(),
        Some("Gateway")
    );
    req["includeSubagent"] = false.into();
    req["assistantId"] = "a".into();
    req["channelKey"] = "channel:cfg:v1".into();
    req["timeZone"] = "Asia/Kathmandu".into();
    req["granularity"] = "hour".into();
    let filtered = store.get_token_usage_statistics(&req).await.unwrap();
    assert_eq!(filtered.total_requests, 1);
    assert_eq!(
        filtered.trend[0].bucket.to_rfc3339(),
        "2026-12-07T18:15:00+00:00"
    );
    req["channelKey"] = "channel:cfg:v2".into();
    assert_eq!(
        store
            .get_token_usage_statistics(&req)
            .await
            .unwrap()
            .total_tokens,
        0
    );
    assert_eq!(
        store.reset_usage(Some("history".into())).await.unwrap(),
        (1, 1)
    );
    let reopened = AiToolsStore::new(base.clone(), config);
    assert_eq!(
        reopened
            .get_token_usage_statistics(&json!({"timeRange":"all","includeSubagent":true}))
            .await
            .unwrap()
            .total_tokens,
        10
    );
}

#[tokio::test]
async fn token_usage_concurrent_retries_emit_once_and_distinct_requests_survive() {
    let dir = TempTestDir::new("usage-retries");
    let config = Arc::new(ConfigStore::new(dir.path.join("config.json")));
    let store = Arc::new(AiToolsStore::new(dir.path.clone(), config));
    let bus = DaemonEventBus::new(32);
    let mut events = bus.subscribe();
    let record = StoredTokenUsageRecord {
        id: "one".into(),
        timestamp: Utc::now(),
        input_tokens: 1,
        output_tokens: 2,
        total_tokens: 3,
        ..Default::default()
    };
    let (a, b) = tokio::join!(
        store.record_token_usage_entry(record.clone(), Some(&bus)),
        store.record_token_usage_entry(record.clone(), Some(&bus))
    );
    assert_eq!(a.unwrap().id, b.unwrap().id);
    assert_eq!(events.try_recv().unwrap().event, "token_usage://recorded");
    assert!(events.try_recv().is_err());
    store
        .record_token_usage_entry(
            StoredTokenUsageRecord {
                id: "two".into(),
                ..record
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        store
            .get_token_usage_statistics(&json!({"timeRange":"all"}))
            .await
            .unwrap()
            .total_tokens,
        6
    );
}

#[tokio::test]
async fn token_usage_repeated_dst_hour_has_two_distinct_instants() {
    let dir = TempTestDir::new("usage-dst");
    let store = AiToolsStore::new(
        dir.path.clone(),
        Arc::new(ConfigStore::new(dir.path.join("cfg"))),
    );
    for t in ["2026-11-01T05:25:00Z", "2026-11-01T06:25:00Z"] {
        store
            .record_token_usage_entry(
                StoredTokenUsageRecord {
                    timestamp: t.parse().unwrap(),
                    input_tokens: 1,
                    total_tokens: 1,
                    ..Default::default()
                },
                None,
            )
            .await
            .unwrap();
    }
    let stats = store
        .get_token_usage_statistics(
            &json!({"timeRange":"all","granularity":"hour","timeZone":"America/New_York"}),
        )
        .await
        .unwrap();
    assert_eq!(stats.trend.len(), 2);
    assert_eq!(stats.hour_of_day[1], 2);
    assert!(store
        .get_token_usage_statistics(&json!({"timeZone":"Invalid/Zone"}))
        .await
        .is_err());
}

#[tokio::test]
async fn token_usage_private_full_page_rolls_over_without_eviction() {
    let dir = TempTestDir::new("usage-segments");
    let cfg = Arc::new(ConfigStore::new(dir.path.join("cfg")));
    let now = Utc::now();
    let pages = dir.path.join("data/token_usage/daemon-records");
    let page = pages.join(format!("{}.00000000.json", now.date_naive()));
    let rows: Vec<_> = (0..TOKEN_USAGE_PAGE_SIZE)
        .map(|i| {
            json!({
                "id":i.to_string(),"timestamp":now,"inputTokens":10,"outputTokens":1
            })
        })
        .collect();
    atomic_write_json(&page, &json!({"version":1,"records":rows})).unwrap();
    let first_page = fs::read(&page).unwrap();
    let left = AiToolsStore::new(dir.path.clone(), cfg.clone());
    let right = AiToolsStore::new(dir.path.clone(), cfg);
    let row = StoredTokenUsageRecord {
        id: "A".into(),
        timestamp: now,
        input_tokens: 4,
        ..Default::default()
    };
    let (a, b) = tokio::join!(
        left.record_token_usage_entry(row.clone(), None),
        right.record_token_usage_entry(
            StoredTokenUsageRecord {
                id: "B".into(),
                ..row
            },
            None
        )
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(fs::read(page).unwrap(), first_page);
    let doc: Value = serde_json::from_slice(
        &fs::read(pages.join(format!("{}.00000001.json", now.date_naive()))).unwrap(),
    )
    .unwrap();
    assert_eq!(doc["records"].as_array().unwrap().len(), 2);
    let stats = left
        .get_token_usage_statistics(&json!({"timeRange":"all"}))
        .await
        .unwrap();
    assert_eq!(stats.total_tokens, TOKEN_USAGE_PAGE_SIZE as u64 * 11 + 8);
}

#[tokio::test]
async fn token_usage_unrouted_receipts_keep_cost_without_inventing_a_channel_or_session() {
    let dir = TempTestDir::new("usage-no-route");
    let cfg = Arc::new(ConfigStore::new(dir.path.join("cfg")));
    let store = AiToolsStore::new(dir.path.clone(), cfg.clone());
    let known = StoredTokenUsageRecord {
        id: "known".into(),
        timestamp: Utc::now(),
        assistant_id: Some("a".into()),
        response_model: Some("gpt-6.2-astra".into()),
        input_tokens: 100_000,
        cached_tokens: 80_000,
        cached_tokens_available: true,
        output_tokens: 1_000,
        ..Default::default()
    };
    store
        .record_token_usage_entry(known.clone(), None)
        .await
        .unwrap();
    let unknown = store
        .record_token_usage_entry(
            StoredTokenUsageRecord {
                id: "unknown".into(),
                unknown_usage: true,
                ..known.clone()
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        (
            unknown.input_tokens,
            unknown.total_tokens,
            unknown.cached_tokens
        ),
        (0, 0, 0)
    );
    store
        .record_token_usage_entry(
            StoredTokenUsageRecord {
                id: "total-only".into(),
                total_tokens: 50,
                input_tokens: 0,
                output_tokens: 0,
                cached_tokens: 0,
                cached_tokens_available: false,
                ..known
            },
            None,
        )
        .await
        .unwrap();

    let reopened = AiToolsStore::new(dir.path.clone(), cfg);
    for s in [&store, &reopened] {
        let req = json!({"timeRange":"all", "assistantId":"a"});
        let stats = s.get_token_usage_statistics(&req).await.unwrap();
        assert_eq!(
            (
                stats.total_requests,
                stats.total_tokens,
                stats.total_sessions
            ),
            (3, 101_050, 0)
        );
        assert_eq!(stats.unknown_usage_requests, 1);
        assert!(stats.by_channel.is_empty() && stats.by_assistant_channel.is_empty());
        let priced: Vec<_> = stats
            .unrouted_models
            .iter()
            .filter_map(|m| m.reference_cost_usd)
            .collect();
        assert_eq!(priced.len(), 1);
        assert!((priced[0] - 0.232).abs() < 1e-9);
        let channel_slice = s
            .get_token_usage_statistics(&json!({"timeRange":"all","channelKey":"not-recorded"}))
            .await
            .unwrap();
        assert_eq!(channel_slice.total_requests, 0);
        assert!(channel_slice.unrouted_models.is_empty());
    }
}

/// Opt-in field diagnostic. Does not start a daemon, create a ledger, reset
/// records, or print session/model/channel identities.
#[tokio::test]
#[ignore = "requires an explicitly selected existing historical ledger"]
async fn inspect_historical_fixture_read_only() {
    let base = PathBuf::from(
        std::env::var_os("FLINT_USAGE_READONLY_FIXTURE")
            .expect("Set FLINT_USAGE_READONLY_FIXTURE to the user root"),
    );
    let sandbox = TempTestDir::new("usage-readonly-config");
    let store = AiToolsStore::new(base, Arc::new(ConfigStore::new(sandbox.path.join("cfg"))));
    let stats = store.get_token_usage_statistics(&json!({"timeRange":"all","granularity":"day","timeZone":"Asia/Shanghai","includeSubagent":true})).await.unwrap();
    assert!(stats.total_tokens > 0, "Expected a populated fixture");
    eprintln!("Read-only ledger: requests={}, tokens={}, sessions={}, days={}, ownerKeys={}, channels={}, routes={}",
        stats.total_requests,stats.total_tokens,stats.total_sessions,stats.trend.len(),stats.by_assistant.len(),stats.by_channel.len(),stats.by_assistant_channel.len());
}

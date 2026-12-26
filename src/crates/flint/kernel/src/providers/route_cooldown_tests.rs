use super::*;
use rand::SeedableRng;

#[test]
fn quota_identity_does_not_split_siblings_or_mix_accounts_and_deployments() {
    let mut cfg = FreehandConfig {
        provider: ProviderKind::OpenAiChat,
        request_url: Some("https://api.example.test/chat".into()),
        model: "deployment".into(),
        ..Default::default()
    };
    let one = QuotaRoute::new(&cfg, Some("first-test-credential"));
    cfg.metadata.insert("assistant_id".into(), "sibling".into());
    cfg.custom_headers
        .insert("x-thread-id".into(), "other-thread".into());
    cfg.custom_headers
        .insert("x-trace-id".into(), "new-trace".into());
    assert!(one == QuotaRoute::new(&cfg, Some("first-test-credential")));
    assert!(one != QuotaRoute::new(&cfg, Some("second-test-credential")));
    cfg.metadata
        .insert("account_instance_id".into(), "bound-account".into());
    let stable = QuotaRoute::new(&cfg, Some("old-token"));
    assert!(stable == QuotaRoute::new(&cfg, Some("rotated-token")));
    cfg.model = "different".into();
    assert!(stable != QuotaRoute::new(&cfg, Some("old-token")));
}

#[test]
fn jitter_is_per_waiter_above_the_floor_not_one_offset_shared_by_the_route() {
    use std::collections::HashSet;
    let floor = Instant::now() + Duration::from_secs(37);
    let mut rng = rand::rngs::StdRng::seed_from_u64(1948);
    let slots: HashSet<_> = (0..32)
        .map(|_| release_at(floor, &mut rng).unwrap())
        .collect();
    assert!(slots.len() > 24);
    for at in slots {
        assert!((Duration::from_millis(5)..=Duration::from_millis(125)).contains(&(at - floor)));
    }
}

#[tokio::test]
async fn shorter_hint_cannot_shrink_an_active_window_and_sleepers_recheck_extensions() {
    let route = QuotaRoute([71; 32]);
    route.publish(0.25);
    let initial = windows().lock().unwrap()[&route].unwrap();
    let cancel = CancellationToken::new();
    let admission = route.admit(Some(2.0), &cancel);
    tokio::pin!(admission);
    assert!(futures_util::poll!(admission.as_mut()).is_pending());
    let extended = Instant::now() + Duration::from_millis(450);
    route.publish(0.45);
    route.publish(0.001);
    assert!(windows().lock().unwrap()[&route].unwrap() >= extended.max(initial));
    admission.await.0.unwrap();
    assert!(Instant::now() >= extended);
}

#[tokio::test]
async fn cancellation_and_unrepresentable_hints_do_not_release_the_next_worker_early() {
    let route = QuotaRoute([83; 32]);
    route.publish(60.0);
    let cancel = CancellationToken::new();
    let admission = route.admit(None, &cancel);
    tokio::pin!(admission);
    assert!(futures_util::poll!(admission.as_mut()).is_pending());
    cancel.cancel();
    assert!(matches!(admission.await.0, Err(ProviderError::Cancelled)));
    assert!(route
        .admit(Some(0.0), &CancellationToken::new())
        .await
        .0
        .is_err());
    route.publish(1e300);
    route.publish(0.0);
    assert!(route
        .admit(None, &CancellationToken::new())
        .await
        .0
        .is_err());
    windows().lock().unwrap().remove(&route);
}

#[tokio::test]
async fn oversized_finite_cooldown_is_skipped_without_poisoning_route() {
    let route = QuotaRoute([91; 32]);
    route.publish(219_062.0);
    assert!(!windows().lock().unwrap().contains_key(&route));
    let (res, waited) = route.admit(None, &CancellationToken::new()).await;
    assert!(res.is_ok());
    assert!(waited.is_zero());
}

#[tokio::test]
async fn admit_fails_fast_when_existing_window_exceeds_cap() {
    let route = QuotaRoute([92; 32]);
    windows()
        .lock()
        .unwrap()
        .insert(route, Some(Instant::now() + Duration::from_secs(3600)));
    let (res, waited) = route.admit(None, &CancellationToken::new()).await;
    assert!(matches!(
        res,
        Err(ProviderError::HttpStatus { status: 429, .. })
    ));
    assert!(waited.is_zero());
    windows().lock().unwrap().remove(&route);
}

#[tokio::test]
async fn admit_notifies_observer_when_waiting_on_shared_cooldown() {
    let route = QuotaRoute([93; 32]);
    route.publish(0.08);
    let mut observed = Vec::new();
    let (res, waited) = route
        .admit_with_observer(None, &CancellationToken::new(), |wait_s| {
            observed.push(wait_s);
        })
        .await;
    assert!(res.is_ok());
    assert!(!waited.is_zero());
    assert_eq!(observed.len(), 1);
    assert!(observed[0] >= 0.05);
    windows().lock().unwrap().remove(&route);
}

#[test]
fn should_publish_cooldown_filters_non_retryable_and_long_resets() {
    // 账号级配额耗尽错误（含顶层/嵌套/数组信封）不应毒化共享路由表。
    assert!(!should_publish_cooldown(
        r#"{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":219062}}"#,
        Some(219_062.0),
        219_062.0,
    ));
    assert!(!should_publish_cooldown(
        r#"{"error":{"code":"usage_limit_reached","message":"limit reached"}}"#,
        None,
        0.25,
    ));
    assert!(!should_publish_cooldown(
        r#"{"error":{"code":"insufficient_quota"}}"#,
        Some(1.0),
        1.0,
    ));
    assert!(!should_publish_cooldown(
        r#"[{"error":{"code":"billing_hard_limit_reached"}}]"#,
        None,
        0.25,
    ));
    // 非 NON_RETRYABLE_CODES 但携带超长 resets_in_seconds 或超长有限 Retry-After 也不写入共享表。
    assert!(!should_publish_cooldown(
        r#"{"error":{"code":"rate_limit_exceeded","resets_in_seconds":219062}}"#,
        None,
        0.25,
    ));
    assert!(!should_publish_cooldown("busy", Some(61.0), 61.0));
    // 短时可重试 429 与 60s 边界保留共享冷却语义。
    assert!(should_publish_cooldown(
        r#"{"error":{"code":"rate_limit_exceeded","resets_in_seconds":30}}"#,
        Some(0.25),
        0.25,
    ));
    assert!(should_publish_cooldown("busy", Some(60.0), 60.0));
    assert!(should_publish_cooldown("busy", None, 0.25));
    // 非有限/溢出提示交由 publish 维持 fail-closed 契约。
    assert!(should_publish_cooldown("busy", Some(1e300), 1e300));
}

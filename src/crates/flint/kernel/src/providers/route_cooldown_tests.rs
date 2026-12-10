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

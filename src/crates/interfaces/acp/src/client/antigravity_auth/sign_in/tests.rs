use super::{validate_answer, validate_link, Phase, SignInFlow, SignInRequest};
use serde_json::{json, to_value};
use uuid::Uuid;

const URL: &str = "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=abcd";

#[test]
fn oauth_authorization_link_accepts_only_the_exact_google_authorize_and_callback() {
    assert_eq!(validate_link(&format!("  {URL}\r")), Some(URL));
    for bad in [
        URL.replace("accounts.google.com", "accounts.google.com.evil.test"),
        URL.replace("accounts.google.com", "evil.test@accounts.google.com"),
        URL.replace("/v2/auth", "/v2/token"),
        URL.replace("response_type=code", "response_type=token"),
        URL.replace("antigravity.google", "callback.evil.test"),
        URL.replace("state=abcd", "state=%0a"),
        format!("{URL}&state=extra"),
        format!("{URL}&redirect_uri=https://evil.test/"),
        format!("{URL}#fragment"),
    ] {
        assert_eq!(validate_link(&bad), None, "{bad}");
    }
}

#[test]
fn pasted_inputs_reject_multiline_and_ambiguous_callback_values() {
    let code = "4/0A-Aa~test_76";
    let callback = "https://antigravity.google/oauth-callback?code=4%2Ftest&state=abcd";
    assert_eq!(validate_answer(&format!(" {code} ")), Some(code));
    assert_eq!(validate_answer(callback), Some(callback));
    for bad in [
        "",
        "first second",
        "first\nsecond",
        "first\u{0085}second",
        "https://fake.test/oauth-callback?code=one",
        "https://antigravity.google/oauth-callback?code=one&code=two",
        "https://antigravity.google/oauth-callback?code=%00",
        "https://antigravity.google/oauth-callback?code=",
        "https://antigravity.google/oauth-callback?code=one#fragment",
    ] {
        assert_eq!(validate_answer(bad), None, "{bad}");
    }
    assert_eq!(validate_answer(&"a".repeat(16_385)), None);
}

#[test]
fn duplicate_link_is_idempotent_but_a_different_link_fails() {
    let id = Uuid::new_v4();
    let mut flow = SignInFlow {
        flow_id: id,
        phase: Phase::Starting,
        verification_url: None,
        error: None,
    };
    flow.receive_link(URL.into()).unwrap();
    assert_eq!(
        to_value(&flow).unwrap(),
        json!({"flowId": id, "phase": "waiting", "verificationUrl": URL})
    );
    flow.phase = Phase::Verifying;
    flow.receive_link(URL.into()).unwrap();
    assert_eq!(to_value(&flow).unwrap()["phase"], "verifying");
    assert!(flow
        .receive_link(URL.replace("state=abcd", "state=efgh"))
        .is_err());
    assert_eq!(to_value(&flow).unwrap()["verificationUrl"], URL);
}

#[test]
fn sign_in_requests_match_the_frontend_discriminant_and_camel_case_fields() {
    let id = Uuid::new_v4();
    let start = serde_json::from_value::<SignInRequest>(
        json!({"action": "start", "intent": "add_account", "geminiDir": "isolated"}),
    )
    .unwrap();
    assert!(
        matches!(start, SignInRequest::Start { intent: super::Intent::AddAccount, gemini_dir: Some(dir) } if dir == "isolated")
    );
    let complete = serde_json::from_value::<SignInRequest>(
        json!({"action": "complete", "flowId": id, "code": "4/test"}),
    )
    .unwrap();
    assert!(
        matches!(complete, SignInRequest::Complete { flow_id, code } if flow_id == id && code == "4/test")
    );
    let cancel =
        serde_json::from_value::<SignInRequest>(json!({"action": "cancel", "flowId": id})).unwrap();
    assert!(matches!(cancel, SignInRequest::Cancel { flow_id } if flow_id == id));
}

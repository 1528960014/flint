use super::*;
use crate::agentic::execution::round_executor::{
    tests::{test_round_context, test_round_executor, RetryTestServer},
    ModelRoundLifecycle,
};
#[test]
fn delegated_budget_exhaustion_reports_consumed_and_allowed() {
    let limits = ExecutionBudgetLimits {
        max_model_requests: 1,
        max_tool_calls: 2,
        max_total_tokens: 40,
    };
    let mut budget = TurnBudget::with_delegation_limits(0, 2_000_000, 0, 0, Some(limits));
    assert!(budget.start_request().is_none());
    let stop = budget.start_request().unwrap();
    assert_eq!(stop.reason(), "budget_exhausted");
    assert_eq!((stop.consumed, stop.limit), (1, 1));
    assert!(TurnBudget::stop_message(stop).contains("1 of 1"));
    assert_eq!(budget.delegation_limits(), Some((1, 2)));
}

#[test]
fn delegated_budget_charges_before_request_and_tool_dispatch() {
    let limits = ExecutionBudgetLimits {
        max_model_requests: 2,
        max_tool_calls: 3,
        max_total_tokens: 100,
    };
    let mut budget = TurnBudget::with_delegation_limits(0, 100, 0, 0, Some(limits));
    assert!(budget.start_request().is_none());
    assert!(budget.start_request().is_none());
    let stop = budget.start_request().unwrap();
    assert_eq!(stop.reason(), "budget_exhausted");
    assert_eq!((stop.consumed, stop.limit), (2, 2));

    let mut budget = TurnBudget::with_delegation_limits(0, 100, 0, 0, Some(limits));
    assert!(budget.charge_tool_calls(2).is_none());
    let stop = budget.charge_tool_calls(2).unwrap();
    assert_eq!(stop.reason(), "budget_exhausted");
    assert_eq!((stop.consumed, stop.limit), (2, 3));
}

#[test]
fn delegated_budget_caps_tokens_below_native_turn_cap() {
    let limits = ExecutionBudgetLimits {
        max_model_requests: 3,
        max_tool_calls: 3,
        max_total_tokens: 50,
    };
    let mut budget = TurnBudget::with_delegation_limits(0, 2_000_000, 0, 0, Some(limits));
    assert_eq!(budget.output_allowance(20).unwrap(), 30);
    budget.record_usage(50);
    let stop = budget.delegated_stop().unwrap();
    assert_eq!(stop.reason(), "budget_exceeded");
    assert_eq!((stop.consumed, stop.limit), (50, 50));
}
use openbitfun_core_types::Message;
use serde_json::json;

#[test]
fn resumed_turn_counts_previous_steps_and_tokens() {
    let mut budget = TurnBudget::new(3, 100, 2, 30);
    assert_eq!(budget.output_allowance(50), Ok(20));
    assert!(budget.before_step().is_none());
    budget.start_step();
    let stop = budget.before_step().unwrap();
    assert_eq!(stop.reason(), "max_steps_reached");
    assert_eq!((stop.consumed, stop.limit), (3, 3));
    budget.record_usage(80);
    let stop = budget.before_step().unwrap();
    assert_eq!(stop.reason(), "budget_exceeded");
    assert_eq!((stop.consumed, stop.limit), (110, 100));
}

#[tokio::test]
async fn token_budget_caps_request_and_closes_pending_tool_calls() {
    let reply = json!({
        "id":"budget", "object":"chat.completion.chunk", "created":1, "model":"retry-test-model",
        "choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_budget","type":"function","function":{"name":"ExecCommand","arguments":"{\"cmd\":\"pwd\"}"}}]},"finish_reason":"tool_calls"}],
        "usage":{"prompt_tokens":40,"completion_tokens":25,"total_tokens":65}
    });
    let server = RetryTestServer::new(vec![(200, format!("data: {reply}\n\ndata: [DONE]\n\n"))]);
    let executor = test_round_executor();
    let mut lifecycle = ModelRoundLifecycle::new();
    lifecycle.turn_budget = Some(TurnBudget::new(3, 60, 0, 0));
    lifecycle.estimated_input_tokens = Some(40);
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        executor.execute_round_with_lifecycle(
            server.client(),
            test_round_context(),
            vec![Message::user("Inspect".into())],
            None,
            None,
            &mut lifecycle,
            None,
            None,
        ),
    )
    .await
    .unwrap()
    .unwrap();

    let requests = server.requests.lock().unwrap();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["max_tokens"], 20);
    let stop = lifecycle.budget_stop.unwrap();
    assert_eq!(stop.reason(), "budget_exceeded");
    assert_eq!((stop.consumed, stop.limit), (65, 60));
    assert_eq!(result.tool_calls[0].tool_id, "call_budget");
    assert_eq!(result.tool_result_messages.len(), 1);
    assert!(matches!(&result.tool_result_messages[0].content,
        crate::agentic::MessageContent::ToolResult { result, is_error: true, .. }
        if result["error"] == "budget_exceeded" && result["executed"] == false));
}

#[tokio::test]
async fn token_budget_refuses_an_input_that_cannot_fit_without_contacting_provider() {
    let server = RetryTestServer::unreachable();
    let mut lifecycle = ModelRoundLifecycle::new();
    lifecycle.turn_budget = Some(TurnBudget::new(3, 60, 0, 37));
    lifecycle.estimated_input_tokens = Some(23);
    let result = test_round_executor()
        .execute_round_with_lifecycle(
            server.client(),
            test_round_context(),
            vec![Message::user("Inspect".into())],
            None,
            None,
            &mut lifecycle,
            None,
            None,
        )
        .await;
    assert!(result.is_err());
    assert!(server.requests.lock().unwrap().is_empty());
    let stop = lifecycle.budget_stop.unwrap();
    assert_eq!(stop.reason(), "budget_exceeded");
    assert_eq!(
        (stop.consumed, stop.limit, stop.next_input_tokens),
        (37, 60, Some(23))
    );
}

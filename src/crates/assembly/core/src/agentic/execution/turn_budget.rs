use crate::agentic::execution::types::ExecutionBudgetLimits;
use openbitfun_events::agentic::{TurnBudgetResource, TurnBudgetStop};

#[derive(Debug, Clone, Copy)]
pub(super) struct TurnBudget {
    steps: usize,
    step_limit: usize,
    tokens: u64,
    token_limit: u64,
    model_requests: u64,
    model_request_limit: u64,
    tool_calls: u64,
    tool_call_limit: u64,
}

impl TurnBudget {
    pub(super) fn new(
        step_limit: usize,
        token_limit: u64,
        previous_steps: usize,
        previous_tokens: u64,
    ) -> Self {
        Self::with_delegation_limits(step_limit, token_limit, previous_steps, previous_tokens, None)
    }

    pub(super) fn with_delegation_limits(
        step_limit: usize,
        token_limit: u64,
        previous_steps: usize,
        previous_tokens: u64,
        delegation_limits: Option<ExecutionBudgetLimits>,
    ) -> Self {
        let (model_request_limit, tool_call_limit, token_limit) = delegation_limits
            .map(|limits| {
                let effective_token_limit = if token_limit == 0 {
                    limits.max_total_tokens
                } else {
                    limits.max_total_tokens.min(token_limit)
                };
                (
                    limits.max_model_requests,
                    limits.max_tool_calls,
                    effective_token_limit,
                )
            })
            .unwrap_or((0, 0, token_limit));
        Self {
            steps: previous_steps,
            step_limit,
            tokens: previous_tokens,
            token_limit,
            model_requests: 0,
            model_request_limit,
            tool_calls: 0,
            tool_call_limit,
        }
    }

    pub(super) fn delegated_stop(&self) -> Option<TurnBudgetStop> {
        if self.model_request_limit > 0 && self.model_requests >= self.model_request_limit {
            Some(TurnBudgetStop {
                resource: TurnBudgetResource::ModelRequests,
                consumed: self.model_requests,
                limit: self.model_request_limit,
                next_input_tokens: None,
            })
        } else if self.tool_call_limit > 0 && self.tool_calls >= self.tool_call_limit {
            Some(TurnBudgetStop {
                resource: TurnBudgetResource::ToolCalls,
                consumed: self.tool_calls,
                limit: self.tool_call_limit,
                next_input_tokens: None,
            })
        } else {
            self.token_stop()
        }
    }

    pub(super) fn start_request(&mut self) -> Option<TurnBudgetStop> {
        if let Some(stop) = self.delegated_stop() {
            return Some(stop);
        }
        if self.model_request_limit > 0 {
            self.model_requests = self.model_requests.saturating_add(1);
        }
        None
    }

    pub(super) fn charge_tool_calls(&mut self, count: usize) -> Option<TurnBudgetStop> {
        let requested = count as u64;
        if self.tool_call_limit > 0 && self.tool_calls.saturating_add(requested) > self.tool_call_limit {
            return Some(TurnBudgetStop {
                resource: TurnBudgetResource::ToolCalls,
                consumed: self.tool_calls,
                limit: self.tool_call_limit,
                next_input_tokens: None,
            });
        }
        self.tool_calls = self.tool_calls.saturating_add(requested);
        None
    }

    pub(super) fn delegation_limits(&self) -> Option<(u64, u64)> {
        (self.model_request_limit > 0).then_some((self.model_request_limit, self.tool_call_limit))
    }

    pub(super) fn consumed_delegation(&self) -> (u64, u64) {
        (self.model_requests, self.tool_calls)
    }


    pub(super) fn before_step(&self) -> Option<TurnBudgetStop> {
        self.token_stop().or_else(|| {
            (self.step_limit != 0 && self.steps >= self.step_limit).then(|| TurnBudgetStop {
                resource: TurnBudgetResource::Steps,
                consumed: self.steps as u64,
                limit: self.step_limit as u64,
                next_input_tokens: None,
            })
        })
    }

    pub(super) fn start_step(&mut self) {
        self.steps = self.steps.saturating_add(1);
    }

    pub(super) fn output_allowance(&self, input: u64) -> Result<u32, TurnBudgetStop> {
        if self.token_limit == 0 {
            return Ok(u32::MAX);
        }
        let remaining = self.token_limit.saturating_sub(self.tokens);
        if remaining <= input {
            return Err(TurnBudgetStop {
                resource: TurnBudgetResource::Tokens,
                consumed: self.tokens,
                limit: self.token_limit,
                next_input_tokens: Some(input),
            });
        }
        Ok(u32::try_from(remaining - input).unwrap_or(u32::MAX))
    }

    pub(super) fn record_usage(&mut self, tokens: u64) {
        self.tokens = self.tokens.saturating_add(tokens);
    }

    pub(super) fn token_stop(&self) -> Option<TurnBudgetStop> {
        (self.token_limit != 0 && self.tokens >= self.token_limit).then(|| TurnBudgetStop {
            resource: TurnBudgetResource::Tokens,
            consumed: self.tokens,
            limit: self.token_limit,
            next_input_tokens: None,
        })
    }

    pub(super) fn stop_message(stop: TurnBudgetStop) -> String {
        match (stop.resource, stop.next_input_tokens) {
            (TurnBudgetResource::Steps, _) => format!("Turn stopped at its model-round limit ({} of {}).", stop.consumed, stop.limit),
            (TurnBudgetResource::Tokens, Some(input)) => format!("Turn stopped at its token budget ({} of {} used; the next request needs an estimated {} input tokens).", stop.consumed, stop.limit, input),
            (TurnBudgetResource::Tokens, None) => format!("Turn stopped at its token budget ({} of {} used).", stop.consumed, stop.limit),
            (TurnBudgetResource::ModelRequests, _) => format!("Subagent stopped at its model request budget ({} of {}).", stop.consumed, stop.limit),
            (TurnBudgetResource::ToolCalls, _) => format!("Subagent stopped at its tool call budget ({} of {}).", stop.consumed, stop.limit),
        }
    }
}

#[cfg(test)]
#[path = "turn_budget_tests.rs"]
mod tests;

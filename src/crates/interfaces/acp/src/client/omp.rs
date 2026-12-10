use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};

use super::session_options::{AcpSessionConfigKind, AcpSessionOptions};
use super::stream::AcpClientStreamEvent;

pub(super) fn is_compact(text: &str) -> bool {
    text.split_whitespace()
        .next()
        .is_some_and(|command| command.eq_ignore_ascii_case("/compact"))
}

/// OMP exposes manual compaction as an advertised session/prompt slash command.
/// As of 19.1.1 the result is an agent message, not a standard UsageUpdate.
#[derive(Default)]
pub(super) struct CompactionReport(String);

impl CompactionReport {
    pub(super) fn observe(&mut self, event: &AcpClientStreamEvent) {
        if let AcpClientStreamEvent::AgentText(text) = event {
            // The receipt is a single short message; do not buffer arbitrary model output.
            const MAX_REPORT_BYTES: usize = 4096;
            if self.0.len() + text.len() <= MAX_REPORT_BYTES {
                self.0.push_str(text);
            }
        }
    }

    pub(super) fn tokens(&self) -> OpenBitFunResult<Option<(u64, u64)>> {
        const COMPLETE: &str = "Compaction complete.";
        let text = self.0.trim();
        if text == COMPLETE {
            return Ok(None);
        }
        if let Some((before, after)) = text
            .strip_prefix("Compaction complete. Tokens: ")
            .and_then(|report| report.split_once(" (saved "))
            .and_then(|(counts, _)| counts.split_once(" -> "))
            .and_then(|(before, after)| Some((before.parse().ok()?, after.parse().ok()?)))
        {
            return Ok(Some((before, after)));
        }
        if text.starts_with("Compaction failed:") || text.starts_with("/compact ") {
            return Err(OpenBitFunError::service(text));
        }
        Err(OpenBitFunError::service(
            "OMP did not confirm that /compact ran; check the external agent output",
        ))
    }
}

pub(super) const THINKING: &str = "thinking";
const EFFORTS: [&str; 8] = [
    "off", "minimal", "low", "medium", "high", "xhigh", "max", "auto",
];

fn normalize_effort(value: &str) -> &str {
    match value.trim() {
        "none" | "disabled" => "off",
        "min" => "minimal",
        "med" => "medium",
        "extra_high" | "very_high" => "xhigh",
        "maximum" => "max",
        other => other,
    }
}

pub(super) fn normalize_options(options: &mut AcpSessionOptions) {
    options.config_options.retain_mut(|option| {
        let AcpSessionConfigKind::Select {
            current_value,
            options,
        } = &mut option.kind
        else {
            return true;
        };
        if option.id == "mode"
            && current_value == "default"
            && options.len() == 1
            && options[0].value == "default"
        {
            // OMP only advertises Plan when its own Plan mode is available.
            return false;
        }
        if option.id != THINKING {
            return true;
        }
        // Rank familiar choices for presentation without rewriting the peer's
        // config values (or dropping a new tier introduced by a newer OMP).
        options.sort_by_key(|candidate| {
            EFFORTS.iter().position(|effort| *effort == normalize_effort(&candidate.value))
                .unwrap_or(EFFORTS.len())
        });
        let mut seen = std::collections::HashSet::new();
        options.retain(|item| !item.value.trim().is_empty() && seen.insert(item.value.clone()));
        // OMP 19.4.8 publishes Off + Auto even for reasoning:false models.
        // Without any realizable effort neither of these is an intensity choice.
        if !options.iter().any(|item| !matches!(normalize_effort(&item.value), "off" | "auto" | "default")) {
            return false;
        }
        if current_value == "default" && !options.iter().any(|c| c.value == *current_value) {
            if let Some(default) = options.iter().find(|c| c.value == "auto").or(options.first()) {
                current_value.clone_from(&default.value);
            }
        }
        options.len() > 1 && options.iter().any(|c| c.value == *current_value)
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_client_protocol::schema::SessionConfigOption;
    use crate::client::session_options::session_options_from_state;
    use serde_json::json;

    #[test]
    fn omp_compaction_requires_the_agent_receipt_and_reads_its_token_report() {
        let report = |chunks: &[&str]| {
            let mut report = CompactionReport::default();
            for chunk in chunks {
                report.observe(&AcpClientStreamEvent::AgentText((*chunk).into()));
            }
            report
        };

        // OMP 19.1.1 writes this exact line through `e.output` after /compact.
        assert_eq!(
            report(&["Compaction complete. Tokens: 120000 -> 8000 (saved 112000)."])
                .tokens()
                .unwrap(),
            Some((120000, 8000))
        );
        // The ACP adapter may split one message across stream events.
        assert_eq!(
            report(&["Compaction complete.", " Tokens: 12 -> 4 (saved 8)."])
                .tokens()
                .unwrap(),
            Some((12, 4))
        );
        assert_eq!(
            report(&["\n Compaction complete. \n"]).tokens().unwrap(),
            None
        );

        let failure = report(&["Compaction failed: provider unavailable"])
            .tokens()
            .unwrap_err();
        assert!(failure.to_string().contains("provider unavailable"));
        assert!(report(&["Compacted the context."]).tokens().is_err());
        assert!(report(&["/compact handoff"]).tokens().is_err());
    }

    #[test]
    fn omp_publishes_advertised_thinking_ids_without_fabricating_controls() {
        let default = json!({"value":"default","name":"Default"});
        let mode = |plan| {
            let mut choices = vec![default.clone()];
            if plan {
                choices.push(json!({"value":"plan","name":"Plan"}));
            }
            json!({"id":"mode","name":"Mode","category":"mode","type":"select",
                "currentValue":"default","options":choices})
        };
        let thinking = json!({"id":"thinking","name":"Thinking","category":"thought_level",
        "type":"select","currentValue":"minimal","options":[
            {"value":"auto","name":"Automatic"},{"value":"off","name":"Off"},
            {"value":"minimal","name":"Minimal"},{"value":"high","name":"High"},
            {"value":"xhigh","name":"Extra High"}
        ]});
        let wire: Vec<SessionConfigOption> =
            serde_json::from_value(json!([mode(false), thinking.clone()])).unwrap();
        let mut options = session_options_from_state(None, &wire, None);
        normalize_options(&mut options);
        let [control] = options.config_options.as_slice() else {
            panic!("expected only the nonredundant thinking control");
        };
        let AcpSessionConfigKind::Select {
            current_value,
            options,
        } = &control.kind
        else {
            panic!("expected a thinking selector");
        };
        assert_eq!(current_value, "minimal");
        assert_eq!(
            options
                .iter()
                .map(|item| item.value.as_str())
                .collect::<Vec<_>>(),
            ["off", "minimal", "high", "xhigh", "auto"]
        );
        let wire =
            serde_json::from_value::<Vec<SessionConfigOption>>(json!([mode(true), thinking]))
                .unwrap();
        let mut options = session_options_from_state(None, &wire, None);
        normalize_options(&mut options);
        assert_eq!(options.config_options[0].id, "mode");
    }

    #[test]
    fn omp_plain_model_off_plus_auto_is_not_a_reasoning_control() {
        let wire: Vec<SessionConfigOption> = serde_json::from_value(json!([{
            "id":"thinking","name":"Thinking","type":"select","currentValue":"off",
            "options":[{"value":"off","name":"Off"},{"value":"auto","name":"Auto"}]
        }])).unwrap();
        let mut options = session_options_from_state(None, &wire, None);
        normalize_options(&mut options);
        assert!(options.config_options.is_empty());
    }

    #[test]
    fn omp_default_thinking_prefers_auto_then_lowest_advertised_effort() {
        let wire: Vec<SessionConfigOption> = serde_json::from_value(json!([{
            "id": "thinking",
            "name": "Thinking",
            "category": "thought_level",
            "type": "select",
            "currentValue": "default",
            "options": [
                {"value": "off", "name": "Off"},
                {"value": "auto", "name": "Auto"},
                {"value": "high", "name": "High"}
            ]
        }]))
        .unwrap();
        let mut options = session_options_from_state(None, &wire, None);
        normalize_options(&mut options);
        let AcpSessionConfigKind::Select { current_value, .. } = &options.config_options[0].kind
        else {
            panic!("expected a thinking selector");
        };
        assert_eq!(current_value, "auto");

        let wire_without_auto: Vec<SessionConfigOption> = serde_json::from_value(json!([{
            "id": "thinking",
            "name": "Thinking",
            "category": "thought_level",
            "type": "select",
            "currentValue": "default",
            "options": [
                {"value": "off", "name": "Off"},
                {"value": "high", "name": "High"}
            ]
        }]))
        .unwrap();
        let mut fallback = session_options_from_state(None, &wire_without_auto, None);
        normalize_options(&mut fallback);
        let AcpSessionConfigKind::Select { current_value, .. } = &fallback.config_options[0].kind
        else {
            panic!("expected a thinking selector");
        };
        assert_eq!(current_value, "off");
    }
}

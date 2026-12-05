use agent_client_protocol::schema::{
    SessionConfigKind, SessionConfigOption, SessionConfigSelectOptions,
};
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

fn fallback_effort_alias(value: &str) -> Option<&'static str> {
    match value {
        "minimal" => Some("low"),
        "low" => Some("minimal"),
        "xhigh" => Some("max"),
        "max" => Some("xhigh"),
        _ => None,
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
        let mut selected = normalize_effort(current_value).to_owned();
        options.retain(|candidate| EFFORTS.contains(&normalize_effort(&candidate.value)));
        // Keep OMP's full per-model adaptive effort tiers in canonical order
        // (off -> minimal -> low -> medium -> high -> xhigh -> max -> auto).
        options.sort_by_key(|candidate| {
            let normalized = normalize_effort(&candidate.value);
            (
                EFFORTS.iter().position(|effort| *effort == normalized),
                candidate.value != normalized,
            )
        });
        for candidate in options.iter_mut() {
            let normalized = normalize_effort(&candidate.value);
            candidate.name = match normalized {
                "off" => "Off",
                "minimal" => "Minimal",
                "low" => "Low",
                "medium" => "Medium",
                "high" => "High",
                "xhigh" => "XHigh",
                "max" => "Max",
                "auto" => "Auto",
                _ => unreachable!("OMP options were filtered to supported efforts"),
            }
            .into();
            if normalized != candidate.value {
                candidate.value = normalized.into();
            }
        }
        options.dedup_by(|right, left| right.value == left.value);
        if !EFFORTS.contains(&selected.as_str())
            || !options.iter().any(|candidate| candidate.value == selected)
        {
            // OMP reports `default` when the model has no explicit selection.
            selected = if options.iter().any(|candidate| candidate.value == "auto") {
                "auto".into()
            } else if options.iter().any(|candidate| candidate.value == "off") {
                "off".into()
            } else {
                options
                    .first()
                    .map(|candidate| candidate.value.clone())
                    .unwrap_or_else(|| "off".into())
            };
        }
        *current_value = selected;
        options
            .iter()
            .any(|candidate| candidate.value == *current_value)
            && options.len() > 1
    });
}

pub(super) fn resolve_thinking_value(
    option: &SessionConfigOption,
    value: &mut String,
) -> OpenBitFunResult<()> {
    if let SessionConfigKind::Select(select) = &option.kind {
        let candidates = match &select.options {
            SessionConfigSelectOptions::Ungrouped(options) => Some(options.as_slice()),
            _ => None,
        };
        if let Some(candidates) = candidates {
            let normalized = normalize_effort(value).to_owned();
            if let Some(candidate) = candidates
                .iter()
                .find(|candidate| candidate.value.0.as_ref() == value.as_str())
            {
                *value = candidate.value.to_string();
                return Ok(());
            }
            if let Some(candidate) = candidates
                .iter()
                .find(|candidate| normalize_effort(candidate.value.0.as_ref()) == normalized)
            {
                *value = candidate.value.to_string();
                return Ok(());
            }
            if let Some(alias) = fallback_effort_alias(&normalized) {
                if let Some(candidate) = candidates
                    .iter()
                    .find(|candidate| normalize_effort(candidate.value.0.as_ref()) == alias)
                {
                    *value = candidate.value.to_string();
                    return Ok(());
                }
            }
        }
    }
    Err(OpenBitFunError::validation(format!(
        "OMP does not advertise thinking level '{value}' for this model"
    )))
}

#[cfg(test)]
mod tests {
    use super::*;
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
    fn omp_thinking_aliases_round_trip_without_fabricating_controls() {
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
        let mut value = "xhigh".to_owned();
        resolve_thinking_value(&wire[1], &mut value).unwrap();
        assert_eq!(value, "xhigh");
        let mut alias_value = "max".to_owned();
        resolve_thinking_value(&wire[1], &mut alias_value).unwrap();
        assert_eq!(alias_value, "xhigh");
        assert!(resolve_thinking_value(&wire[1], &mut "medium".into()).is_err());

        let wire =
            serde_json::from_value::<Vec<SessionConfigOption>>(json!([mode(true), thinking]))
                .unwrap();
        let mut options = session_options_from_state(None, &wire, None);
        normalize_options(&mut options);
        assert_eq!(options.config_options[0].id, "mode");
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

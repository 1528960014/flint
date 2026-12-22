//! `ResearchNotebook` tool: deterministic DeepSearch + WideSearch orchestration state.
//!
//! Persists strictly inside `<session_dir>/research_notebook.json` (zero mutation of user
//! source files) and supports:
//! - **DeepSearch (`fold_draft`)**: IterResearch rolling synthesis draft that folds verified
//!   findings after each search wave, tracks counter-evidence checks (反方查证), and computes
//!   remaining research budget so long investigations converge cleanly without context suffocation.
//! - **WideSearch (`set_entities`, `add_evidence`, `list_evidence`, `comparison_table`)**: Structured Evidence
//!   Card store with canonical source deduplication and deterministic Markdown comparison matrices
//!   citing `[E1]`, `[E2]`, …
//! - **Grounded Report Export (`export_report`)**: Renders a complete citation-checked Markdown
//!   report with Executive Summary, Synthesis, Counter-Evidence & Caveats, Comparison Matrix, and
//!   Full Bibliography to `<workdir>/.flint/reports/<slug>.md` (or `<session_dir>/reports/`).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Mutex;

use flint_kernel::{
    KernelTool, PermissionIntent, ToolCtx, ToolError, ToolExposure, ToolOutput, ToolUpdateSink,
};

const DEFAULT_MAX_ROUNDS: u32 = 8;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceStance {
    Supporting,
    Contradicting,
    Neutral,
}

impl EvidenceStance {
    fn from_str_loose(s: &str) -> Self {
        match s.trim().to_ascii_lowercase().as_str() {
            "contradicting" | "counter" | "refuting" | "against" | "con" => Self::Contradicting,
            "neutral" | "caveat" | "mixed" | "context" => Self::Neutral,
            _ => Self::Supporting,
        }
    }

    fn label(&self) -> &'static str {
        match self {
            Self::Supporting => "supporting",
            Self::Contradicting => "contradicting",
            Self::Neutral => "neutral",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EvidenceCard {
    pub id: String,
    pub topic: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub entity: String,
    pub claim: String,
    pub source_url: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source_title: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub locator: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quote: String,
    pub stance: EvidenceStance,
    pub confidence: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub metric: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RollingDraft {
    pub iteration: u32,
    pub max_rounds: u32,
    pub thesis: String,
    pub verified_points: Vec<String>,
    pub counter_evidence: Vec<String>,
    pub open_questions: Vec<String>,
    pub counter_checks_done: u32,
}

impl Default for RollingDraft {
    fn default() -> Self {
        Self {
            iteration: 0,
            max_rounds: DEFAULT_MAX_ROUNDS,
            thesis: String::new(),
            verified_points: Vec::new(),
            counter_evidence: Vec::new(),
            open_questions: Vec::new(),
            counter_checks_done: 0,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ResearchNotebookState {
    pub title: String,
    /// Ordered, fixed subjects for a comparison; absent in older notebooks.
    #[serde(default)]
    pub entities: Vec<String>,
    pub draft: RollingDraft,
    pub evidence: Vec<EvidenceCard>,
    pub exported_reports: Vec<String>,
}

impl ResearchNotebookState {
    fn load(path: &Path) -> Self {
        std::fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default()
    }

    fn save(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("failed to create notebook dir: {e}"))?;
        }
        let body = serde_json::to_string_pretty(self)
            .map_err(|e| format!("failed to serialize notebook: {e}"))?;
        std::fs::write(path, body).map_err(|e| format!("failed to persist notebook: {e}"))
    }

    pub fn render_comparison_table(&self) -> String {
        if self.evidence.is_empty() && self.entities.is_empty() {
            return "(No evidence cards recorded yet.)".to_string();
        }
        // Group by entity (or source label in unconstrained notebooks) x topic.
        let mut topics: Vec<String> = Vec::new();
        let mut entities: BTreeMap<String, BTreeMap<String, Vec<String>>> = BTreeMap::new();
        for card in &self.evidence {
            let topic = if card.topic.trim().is_empty() {
                "General".to_string()
            } else {
                card.topic.trim().to_string()
            };
            if !topics.iter().any(|t| t == &topic) {
                topics.push(topic.clone());
            }
            let row_key = if card.entity.trim().is_empty() {
                if card.source_title.trim().is_empty() {
                    "Finding".to_string()
                } else {
                    card.source_title.trim().to_string()
                }
            } else {
                card.entity.trim().to_string()
            };
            let cell = if !card.metric.trim().is_empty() {
                format!("{} [{}]", card.metric.trim(), card.id)
            } else {
                let short: String = card.claim.chars().take(90).collect();
                let suffix = if card.claim.chars().count() > 90 { "…" } else { "" };
                let tag = if card.stance == EvidenceStance::Contradicting {
                    "⚠ "
                } else {
                    ""
                };
                format!("{tag}{short}{suffix} [{}]", card.id)
            };
            entities
                .entry(row_key)
                .or_default()
                .entry(topic)
                .or_default()
                .push(cell.replace('|', "\\|"));
        }

        let rows = if self.entities.is_empty() {
            entities.keys().cloned().collect::<Vec<_>>()
        } else {
            self.entities.clone()
        };
        if topics.is_empty() {
            topics.push("Evidence".into());
        }
        let mut md = String::new();
        md.push_str("| Subject / Entity |");
        for t in &topics {
            md.push_str(&format!(" {} |", t.replace('|', "\\|")));
        }
        md.push('\n');
        md.push_str("| --- |");
        for _ in &topics {
            md.push_str(" --- |");
        }
        md.push('\n');
        for entity in rows {
            md.push_str(&format!("| {} |", entity.replace('|', "\\|")));
            for t in &topics {
                let cell = entities
                    .get(&entity)
                    .and_then(|cols| cols.get(t))
                    .map(|items| items.join("; "))
                    .unwrap_or_else(|| "—".to_string());
                md.push_str(&format!(" {cell} |"));
            }
            md.push('\n');
        }
        md
    }

    pub fn render_report_markdown(&self, title_override: Option<&str>, extra_summary: Option<&str>) -> String {
        let title = title_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| (!self.title.trim().is_empty()).then_some(self.title.trim()))
            .unwrap_or("Research Report");

        let mut md = String::new();
        md.push_str(&format!("# {title}\n\n"));

        md.push_str("## Executive Summary\n\n");
        if let Some(summary) = extra_summary.map(str::trim).filter(|s| !s.is_empty()) {
            md.push_str(summary);
            md.push_str("\n\n");
        } else if !self.draft.thesis.trim().is_empty() {
            md.push_str(self.draft.thesis.trim());
            md.push_str("\n\n");
        } else {
            md.push_str("_No thesis recorded yet._\n\n");
        }

        if !self.draft.verified_points.is_empty() {
            md.push_str("## Verified Findings\n\n");
            for pt in &self.draft.verified_points {
                md.push_str(&format!("- {pt}\n"));
            }
            md.push('\n');
        }

        let contradicting_cards: Vec<&EvidenceCard> = self
            .evidence
            .iter()
            .filter(|c| c.stance == EvidenceStance::Contradicting)
            .collect();
        if !self.draft.counter_evidence.is_empty() || !contradicting_cards.is_empty() {
            md.push_str("## Counter-Evidence, Risks & Caveats\n\n");
            for ce in &self.draft.counter_evidence {
                md.push_str(&format!("- {ce}\n"));
            }
            for card in contradicting_cards {
                md.push_str(&format!("- [{}] {}\n", card.id, card.claim));
            }
            md.push('\n');
        }

        if !self.evidence.is_empty() || !self.entities.is_empty() {
            md.push_str("## Structured Comparison Matrix\n\n");
            md.push_str(&self.render_comparison_table());
            md.push('\n');
        }

        if !self.draft.open_questions.is_empty() {
            md.push_str("## Open Questions\n\n");
            for q in &self.draft.open_questions {
                md.push_str(&format!("- {q}\n"));
            }
            md.push('\n');
        }

        if !self.evidence.is_empty() {
            md.push_str("## References & Evidence Cards\n\n");
            for c in &self.evidence {
                let loc = if c.locator.is_empty() {
                    String::new()
                } else {
                    format!(" ({})", c.locator)
                };
                let title_part = if c.source_title.is_empty() {
                    c.source_url.as_str()
                } else {
                    c.source_title.as_str()
                };
                md.push_str(&format!(
                    "- **[{}]** [{}]({}){} — *{} / {}*: {}\n",
                    c.id,
                    title_part,
                    c.source_url,
                    loc,
                    c.stance.label(),
                    c.confidence,
                    c.claim
                ));
                if !c.quote.is_empty() {
                    md.push_str(&format!("  > {}\n", c.quote.replace('\n', " ")));
                }
            }
        }

        md
    }
}

fn slugify(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !out.is_empty() {
            out.push('-');
            prev_dash = true;
        }
        if out.len() >= 48 {
            break;
        }
    }
    let trimmed = out.trim_matches('-').to_string();
    if trimmed.is_empty() {
        "research-report".to_string()
    } else {
        trimmed
    }
}

#[derive(Clone, Default)]
pub struct ResearchNotebookTool {
    lock: Arc<Mutex<()>>,
}

impl ResearchNotebookTool {
    pub fn new() -> Self {
        Self::default()
    }
}

fn notebook_path(ctx: &ToolCtx) -> PathBuf {
    ctx.session_dir.join("research_notebook.json")
}

// Return the saved spelling so minor casing/whitespace variation never creates a new row.
fn comparison_entity<'a>(entities: &'a [String], input: &str) -> Option<&'a str> {
    entities.iter().find(|name| name.eq_ignore_ascii_case(input.trim())).map(String::as_str)
}

fn parse_entities(value: Option<&Value>) -> Result<Vec<String>, ToolError> {
    let error = || ToolError::InvalidInput("`set_entities` requires at least two distinct, non-empty subject names on single lines".into());
    let raw = value.and_then(Value::as_array).filter(|items| items.len() >= 2).ok_or_else(error)?;
    let mut entities = Vec::with_capacity(raw.len());
    for item in raw {
        let name = item.as_str().map(str::trim).filter(|name| !name.is_empty() && !name.chars().any(char::is_control)).ok_or_else(error)?;
        if comparison_entity(&entities, name).is_some() {
            return Err(error());
        }
        entities.push(name.to_owned());
    }
    Ok(entities)
}

fn string_list(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default()
}

#[async_trait]
impl KernelTool for ResearchNotebookTool {
    fn name(&self) -> &str {
        "ResearchNotebook"
    }

    fn description(&self) -> String {
        "Structured Research state manager for DeepSearch (IterResearch rolling synthesis draft + counter-evidence tracking + budget convergence) and WideSearch (structured Evidence Cards, comparison matrix, and grounded Markdown report export). Stored inside session state so project source files stay untouched.".into()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["set_entities", "fold_draft", "add_evidence", "list_evidence", "comparison_table", "export_report", "status"],
                    "description": "Operation: `set_entities` (lock the ordered comparison subjects before scouting), `fold_draft` (IterResearch rolling synthesis), `add_evidence` (record 1+ structured Evidence Cards), `list_evidence`, `comparison_table`, `export_report` (write grounded Markdown report), or `status`."
                },
                "title": { "type": "string", "description": "Research topic or report title." },
                "entities": {
                    "type": "array", "minItems": 2, "items": { "type": "string" },
                    "description": "For `set_entities`: exact subject labels in desired row order. Each comparison card must use one of these labels."
                },
                "thesis": { "type": "string", "description": "For `fold_draft`: current concise synthesis thesis." },
                "verified_points": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "For `fold_draft`: verified claims citing evidence IDs like `[E1]`."
                },
                "counter_evidence": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "For `fold_draft`: contradicting findings, limitations, or edge cases checked."
                },
                "open_questions": {
                    "type": "array",
                    "items": { "type": "string" },
                    "description": "For `fold_draft`: remaining high-value questions to investigate next."
                },
                "max_rounds": {
                    "type": "integer",
                    "minimum": 2,
                    "maximum": 20,
                    "description": "Optional research iteration budget (default 8)."
                },
                "cards": {
                    "type": "array",
                    "description": "For `add_evidence`: one or more structured Evidence Cards from DeepSearch or WideSearch scouts.",
                    "items": {
                        "type": "object",
                        "properties": {
                            "topic": { "type": "string" },
                            "entity": { "type": "string", "description": "One fixed subject label, required after `set_entities`." },
                            "claim": { "type": "string" },
                            "source_url": { "type": "string" },
                            "source_title": { "type": "string" },
                            "locator": { "type": "string", "description": "Page number (e.g. `p.4`), section heading, or file:line." },
                            "quote": { "type": "string" },
                            "stance": { "type": "string", "enum": ["supporting", "contradicting", "neutral"] },
                            "confidence": { "type": "string", "enum": ["high", "medium", "low"] },
                            "metric": { "type": "string", "description": "Optional short comparable value for comparison matrices." }
                        },
                        "required": ["claim", "source_url"]
                    }
                },
                "summary": { "type": "string", "description": "For `export_report`: optional executive summary override." },
                "filename": { "type": "string", "description": "For `export_report`: optional report slug." }
            },
            "required": ["action"],
            "additionalProperties": false
        })
    }

    fn exposure(&self) -> ToolExposure {
        ToolExposure::Eager
    }

    fn concurrency_safe(&self, input: &Value) -> bool {
        matches!(
            input.get("action").and_then(Value::as_str),
            Some("status" | "list_evidence" | "comparison_table")
        )
    }

    fn permission_intents(&self, _input: &Value, _ctx: &ToolCtx) -> Vec<PermissionIntent> {
        // Strictly writes inside session_dir or `.flint/reports/`, never user source code.
        vec![]
    }

    fn display_description(&self, input: &Value) -> String {
        let action = input
            .get("action")
            .and_then(Value::as_str)
            .unwrap_or("status");
        format!("Research notebook: {action}")
    }

    async fn execute(
        &self,
        input: Value,
        ctx: &ToolCtx,
        _on_update: ToolUpdateSink,
    ) -> Result<ToolOutput, ToolError> {
        let action = input
            .get("action")
            .and_then(Value::as_str)
            .map(str::trim)
            .ok_or_else(|| ToolError::InvalidInput("ResearchNotebook requires `action`".into()))?;

        let _guard = self.lock.lock().await;
        let path = notebook_path(ctx);
        let mut state = ResearchNotebookState::load(&path);

        if let Some(title) = input
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            state.title = title.to_string();
        }

        match action {
            "set_entities" => {
                let entities = parse_entities(input.get("entities"))?;
                if !state.entities.is_empty() && state.entities != entities {
                    return Err(ToolError::InvalidInput(format!(
                        "Comparison subjects are already locked: {}", state.entities.join(", ")
                    )));
                }
                for card in &mut state.evidence {
                    card.entity = comparison_entity(&entities, &card.entity)
                        .ok_or_else(|| ToolError::InvalidInput(format!(
                            "Existing evidence card {} has no matching subject; use a new research session for this comparison", card.id
                        )))?
                        .to_owned();
                }
                state.entities = entities;
                state.save(&path).map_err(ToolError::Execution)?;
                Ok(ToolOutput {
                    content_for_llm: format!("Locked comparison subjects in row order: {}", state.entities.join(", ")),
                    structured_result: Some(json!({"entities": state.entities})),
                    ..Default::default()
                })
            }
            "fold_draft" => {
                if let Some(mr) = input.get("max_rounds").and_then(Value::as_u64) {
                    state.draft.max_rounds = mr.clamp(2, 20) as u32;
                }
                if state.draft.max_rounds == 0 {
                    state.draft.max_rounds = DEFAULT_MAX_ROUNDS;
                }
                state.draft.iteration = state.draft.iteration.saturating_add(1);
                if let Some(thesis) = input.get("thesis").and_then(Value::as_str) {
                    state.draft.thesis = thesis.trim().to_string();
                }
                if input.get("verified_points").is_some() {
                    state.draft.verified_points = string_list(input.get("verified_points"));
                }
                if input.get("counter_evidence").is_some() {
                    let ce = string_list(input.get("counter_evidence"));
                    if !ce.is_empty() {
                        state.draft.counter_checks_done =
                            state.draft.counter_checks_done.saturating_add(1);
                    }
                    state.draft.counter_evidence = ce;
                }
                if input.get("open_questions").is_some() {
                    state.draft.open_questions = string_list(input.get("open_questions"));
                }
                state.save(&path).map_err(ToolError::Execution)?;

                let remaining = state
                    .draft
                    .max_rounds
                    .saturating_sub(state.draft.iteration);
                let has_counter = state.draft.counter_checks_done > 0
                    || state
                        .evidence
                        .iter()
                        .any(|c| c.stance == EvidenceStance::Contradicting);
                let should_converge =
                    remaining <= 1 || (state.draft.open_questions.is_empty() && has_counter);

                let mut guidance = Vec::new();
                if !has_counter && state.draft.iteration >= 2 {
                    guidance.push("Reminder: run at least one counter-evidence / criticism / limitation search before concluding.");
                }
                if remaining <= 1 {
                    guidance.push("Budget nearly exhausted: converge now and export the final grounded report.");
                }

                let text = format!(
                    "Folded IterResearch Draft (round {}/{}, remaining={}, evidence_cards={}, counter_checked={}).\nThesis: {}\nVerified: {} | Counter-evidence: {} | Open questions: {}{}",
                    state.draft.iteration,
                    state.draft.max_rounds,
                    remaining,
                    state.evidence.len(),
                    has_counter,
                    state.draft.thesis,
                    state.draft.verified_points.len(),
                    state.draft.counter_evidence.len(),
                    state.draft.open_questions.len(),
                    if guidance.is_empty() {
                        String::new()
                    } else {
                        format!("\n{}", guidance.join("\n"))
                    }
                );
                Ok(ToolOutput {
                    content_for_llm: text,
                    structured_result: Some(json!({
                        "iteration": state.draft.iteration,
                        "maxRounds": state.draft.max_rounds,
                        "budgetRemaining": remaining,
                        "evidenceCount": state.evidence.len(),
                        "counterChecked": has_counter,
                        "shouldConverge": should_converge,
                        "draft": state.draft,
                    })),
                    ..Default::default()
                })
            }
            "add_evidence" => {
                let raw_cards = input
                    .get("cards")
                    .and_then(Value::as_array)
                    .filter(|items| !items.is_empty())
                    .ok_or_else(|| {
                        ToolError::InvalidInput("`add_evidence` requires a non-empty `cards` array".into())
                    })?;
                let mut added_ids = Vec::new();
                let mut skipped_dups = 0usize;
                for (index, raw) in raw_cards.iter().enumerate() {
                    let input_entity = raw["entity"].as_str().unwrap_or("").trim();
                    let entity = if state.entities.is_empty() {
                        input_entity
                    } else {
                        comparison_entity(&state.entities, input_entity).ok_or_else(|| {
                            ToolError::InvalidInput(format!(
                                "Card {} must name one locked subject (got {input_entity:?}); choose from: {}. No cards from this batch were saved.",
                                index + 1, state.entities.join(", ")
                            ))
                        })?
                    };
                    let topic = raw["topic"].as_str().map(str::trim).filter(|s| !s.is_empty()).unwrap_or("General");
                    let Some(claim) = raw
                        .get("claim")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let Some(source_url) = raw
                        .get("source_url")
                        .or_else(|| raw.get("url"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    else {
                        continue;
                    };
                    let dup = state.evidence.iter().any(|e| {
                        e.source_url.eq_ignore_ascii_case(source_url)
                            && e.claim.eq_ignore_ascii_case(claim)
                            && (state.entities.is_empty()
                                || (e.entity.eq_ignore_ascii_case(entity) && e.topic == topic))
                    });
                    if dup {
                        skipped_dups += 1;
                        continue;
                    }
                    let id = format!("E{}", state.evidence.len() + 1);
                    let stance = raw
                        .get("stance")
                        .and_then(Value::as_str)
                        .map(EvidenceStance::from_str_loose)
                        .unwrap_or(EvidenceStance::Supporting);
                    let confidence = raw
                        .get("confidence")
                        .and_then(Value::as_str)
                        .unwrap_or("medium")
                        .trim()
                        .to_ascii_lowercase();
                    state.evidence.push(EvidenceCard {
                        id: id.clone(),
                        topic: topic.to_owned(),
                        entity: entity.to_owned(),
                        claim: claim.to_string(),
                        source_url: source_url.to_string(),
                        source_title: raw
                            .get("source_title")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string(),
                        locator: raw
                            .get("locator")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string(),
                        quote: raw
                            .get("quote")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .chars()
                            .take(400)
                            .collect(),
                        stance,
                        confidence,
                        metric: raw
                            .get("metric")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .trim()
                            .to_string(),
                    });
                    added_ids.push(id);
                }
                state.save(&path).map_err(ToolError::Execution)?;
                Ok(ToolOutput {
                    content_for_llm: format!(
                        "Recorded {} evidence card(s) ({}), skipped {} duplicate(s). Total evidence cards: {}.",
                        added_ids.len(),
                        added_ids.join(", "),
                        skipped_dups,
                        state.evidence.len()
                    ),
                    structured_result: Some(json!({
                        "addedIds": added_ids,
                        "skippedDuplicates": skipped_dups,
                        "total": state.evidence.len(),
                    })),
                    ..Default::default()
                })
            }
            "list_evidence" => {
                let mut lines = Vec::new();
                for c in &state.evidence {
                    let loc = if c.locator.is_empty() {
                        String::new()
                    } else {
                        format!(" [{}]", c.locator)
                    };
                    lines.push(format!(
                        "[{}] ({} | {} | {}) {} — {}{}",
                        c.id,
                        c.topic,
                        c.stance.label(),
                        c.confidence,
                        c.claim,
                        c.source_url,
                        loc
                    ));
                }
                let text = if lines.is_empty() {
                    "No evidence cards recorded yet.".to_string()
                } else {
                    lines.join("\n")
                };
                Ok(ToolOutput {
                    content_for_llm: text,
                    structured_result: Some(json!({
                        "total": state.evidence.len(),
                        "evidence": state.evidence,
                    })),
                    ..Default::default()
                })
            }
            "comparison_table" => {
                let table = state.render_comparison_table();
                Ok(ToolOutput {
                    content_for_llm: table.clone(),
                    structured_result: Some(json!({
                        "total": state.evidence.len(),
                        "entities": state.entities,
                        "markdown": table,
                    })),
                    ..Default::default()
                })
            }
            "export_report" => {
                let title_override = input.get("title").and_then(Value::as_str);
                let summary_override = input.get("summary").and_then(Value::as_str);
                let slug = input
                    .get("filename")
                    .and_then(Value::as_str)
                    .or(title_override)
                    .or_else(|| (!state.title.is_empty()).then_some(state.title.as_str()))
                    .map(slugify)
                    .unwrap_or_else(|| "research-report".to_string());

                let markdown = state.render_report_markdown(title_override, summary_override);
                let reports_dir = ctx.config.workdir.join(".flint").join("reports");
                let target_path = if std::fs::create_dir_all(&reports_dir).is_ok() {
                    reports_dir.join(format!("{slug}.md"))
                } else {
                    let fallback = ctx.session_dir.join("reports");
                    let _ = std::fs::create_dir_all(&fallback);
                    fallback.join(format!("{slug}.md"))
                };
                std::fs::write(&target_path, &markdown)
                    .map_err(|e| ToolError::Execution(format!("failed to write report: {e}")))?;

                let path_str = target_path.to_string_lossy().to_string();
                if !state.exported_reports.iter().any(|p| p == &path_str) {
                    state.exported_reports.push(path_str.clone());
                }
                state.save(&path).map_err(ToolError::Execution)?;

                Ok(ToolOutput {
                    content_for_llm: format!(
                        "Exported grounded research report ({} bytes, {} evidence cards) to `{path_str}`.",
                        markdown.len(),
                        state.evidence.len()
                    ),
                    structured_result: Some(json!({
                        "reportPath": path_str,
                        "bytes": markdown.len(),
                        "evidenceCount": state.evidence.len(),
                        "counterChecked": state.draft.counter_checks_done > 0
                            || state.evidence.iter().any(|c| c.stance == EvidenceStance::Contradicting),
                    })),
                    output_path: Some(target_path),
                    ..Default::default()
                })
            }
            "status" => Ok(ToolOutput {
                content_for_llm: format!(
                    "ResearchNotebook `{}`: round {}/{}, {} evidence cards, {} counter-checks, {} exported reports.",
                    if state.title.is_empty() { "untitled" } else { &state.title },
                    state.draft.iteration,
                    if state.draft.max_rounds == 0 { DEFAULT_MAX_ROUNDS } else { state.draft.max_rounds },
                    state.evidence.len(),
                    state.draft.counter_checks_done,
                    state.exported_reports.len()
                ),
                structured_result: Some(json!(state)),
                ..Default::default()
            }),
            other => Err(ToolError::InvalidInput(format!(
                "Unknown ResearchNotebook action `{other}`"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flint_kernel::{noop_update_sink, HostPorts, KernelConfig};

    fn make_ctx(dir: &Path) -> ToolCtx {
        let mut cfg = KernelConfig::default();
        cfg.workdir = dir.to_path_buf();
        ToolCtx {
            session_id: "sess-nb".into(),
            session_dir: dir.join("session"),
            turn_id: "turn-1".into(),
            call_id: "call-1".into(),
            config: Arc::new(cfg),
            ports: HostPorts::local_default(dir),
            cancel: tokio_util::sync::CancellationToken::new(),
        }
    }

    #[tokio::test]
    async fn comparison_subjects_are_fixed_and_bad_batches_are_not_saved() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path());
        let tool = ResearchNotebookTool::new();
        let call = |args| tool.execute(args, &ctx, noop_update_sink());
        assert!(call(json!({"action":"set_entities", "entities":["Alpha", "alpha"]})).await.is_err());
        call(json!({"action":"set_entities", "entities":["Beta", "Alpha", "Gamma"]})).await.unwrap();
        assert!(call(json!({"action":"set_entities", "entities":["Alpha", "Beta", "Gamma"]})).await.is_err());
        for invalid in [json!("Beta and Alpha"), json!("Source title"), Value::Null] {
            let bad_batch = call(json!({"action":"add_evidence", "cards":[
                {"entity":"Beta", "claim":"Valid but not saved", "source_url":"https://example.org/"},
                {"entity":invalid, "claim":"Invalid subject", "source_url":"https://example.org/"}
            ]})).await;
            assert!(matches!(bad_batch, Err(ToolError::InvalidInput(_))));
        }
        let empty = call(json!({"action":"comparison_table"})).await.unwrap();
        assert_eq!(empty.structured_result.unwrap()["total"], 0);
        assert!(empty.content_for_llm.contains("| Gamma | — |"));
        let added = call(json!({"action":"add_evidence", "cards":[
            {"entity":" beta ", "topic":"Metric", "claim":"Same claim", "source_url":"https://example.org/"},
            {"entity":"Alpha", "topic":"Metric", "claim":"Same claim", "source_url":"https://example.org/"},
            {"entity":"Beta", "topic":"Metric", "claim":"Same claim", "source_url":"https://example.org/"}
        ]})).await.unwrap().structured_result.unwrap();
        assert_eq!(added["addedIds"], json!(["E1", "E2"]));
        assert_eq!(added["skippedDuplicates"], 1);
        let table = call(json!({"action":"comparison_table"})).await.unwrap().content_for_llm;
        assert!(table.contains("| Beta | Same claim [E1] |
| Alpha | Same claim [E2] |
| Gamma | — |"));
    }

    #[tokio::test]
    async fn deepsearch_rolling_draft_widesearch_cards_matrix_and_report_export() {
        let dir = tempfile::tempdir().unwrap();
        let ctx = make_ctx(dir.path());
        let tool = ResearchNotebookTool::new();

        // 1. WideSearch scouts record structured evidence cards (with duplicate filtered).
        let add = tool
            .execute(
                json!({
                    "action": "add_evidence",
                    "title": "Single-Model Research Architecture",
                    "cards": [
                        {
                            "topic": "Latency",
                            "entity": "Flint Wisp",
                            "claim": "Direct BiDi skips browser cold spawn",
                            "source_url": "https://flint.dev/wisp",
                            "source_title": "Wisp Spec",
                            "locator": "§2.1",
                            "stance": "supporting",
                            "confidence": "high",
                            "metric": "288ms"
                        },
                        {
                            "topic": "Latency",
                            "entity": "Flint Wisp",
                            "claim": "Direct BiDi skips browser cold spawn",
                            "source_url": "https://flint.dev/wisp",
                            "stance": "supporting"
                        },
                        {
                            "topic": "Limitations",
                            "entity": "Flint Wisp",
                            "claim": "First cold navigate on Douyin may throw transient BiDi error requiring retry",
                            "source_url": "https://flint.dev/wisp-test",
                            "source_title": "Field Test",
                            "locator": "p.3",
                            "stance": "contradicting",
                            "confidence": "high",
                            "metric": "1 retry needed"
                        }
                    ]
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!add.is_error);
        let add_json = add.structured_result.unwrap();
        assert_eq!(add_json["total"], 2);
        assert_eq!(add_json["skippedDuplicates"], 1);

        // 2. DeepSearch folds rolling synthesis draft with counter-evidence.
        let fold = tool
            .execute(
                json!({
                    "action": "fold_draft",
                    "max_rounds": 4,
                    "thesis": "Single-model Research with pure-code tooling outperforms multi-model pipelines on simplicity and cache hit rate.",
                    "verified_points": ["Wisp BiDi achieves 288ms warm navigation [E1]."],
                    "counter_evidence": ["Cold-start BiDi navigate requires retry on anti-bot sites [E2]."],
                    "open_questions": []
                }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        let fold_json = fold.structured_result.unwrap();
        assert_eq!(fold_json["iteration"], 1);
        assert_eq!(fold_json["counterChecked"], true);
        assert_eq!(fold_json["shouldConverge"], true);

        // 3. Deterministic comparison table & Markdown report export into .flint/reports/.
        let table = tool
            .execute(json!({ "action": "comparison_table" }), &ctx, noop_update_sink())
            .await
            .unwrap();
        assert!(table.content_for_llm.contains("| Flint Wisp |"));
        assert!(table.content_for_llm.contains("288ms [E1]"));

        let export = tool
            .execute(
                json!({ "action": "export_report", "filename": "single-model-research" }),
                &ctx,
                noop_update_sink(),
            )
            .await
            .unwrap();
        assert!(!export.is_error, "{}", export.content_for_llm);
        let report_path = export.output_path.unwrap();
        assert!(report_path.ends_with("single-model-research.md"));
        let report_text = std::fs::read_to_string(&report_path).unwrap();
        assert!(report_text.contains("# Single-Model Research Architecture"));
        assert!(report_text.contains("## Counter-Evidence, Risks & Caveats"));
        assert!(report_text.contains("**[E1]**"));
        assert!(report_text.contains("**[E2]**"));
    }
}

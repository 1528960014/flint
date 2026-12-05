//! InitSpark tool — create a new Flint Spark from a curated visual archetype blueprint.

use super::miniapp_blueprints::{build_blueprint, SUPPORTED_TEMPLATES};
use crate::agentic::tools::framework::{PermissionIntent, Tool, ToolResult, ToolUseContext};
use crate::infrastructure::events::{emit_global_event, BackendEvent};
use crate::miniapp::try_get_global_miniapp_manager;
use crate::miniapp::types::{
    FsPermissions, MiniAppPermissions, MiniAppSource, NetPermissions, ShellPermissions,
};
use crate::util::errors::{OpenBitFunError, OpenBitFunResult};
use async_trait::async_trait;
use serde_json::{json, Value};

const SKELETON_WORKER_JS: &str = r#"// Node.js Worker — export methods callable via app.call('methodName', params).
// module.exports = {
//   async 'myMethod'(params) { return { result: 'ok' }; },
// };
"#;

pub struct InitMiniAppTool;

impl InitMiniAppTool {
    pub fn new() -> Self {
        Self
    }
}

impl Default for InitMiniAppTool {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl Tool for InitMiniAppTool {
    fn name(&self) -> &str {
        "InitSpark"
    }

    async fn description(&self) -> OpenBitFunResult<String> {
        Ok(r#"Create a new Flint Spark skeleton from a curated high-craft visual archetype blueprint. After creation, use Read/Write/Edit file tools to implement the Spark UI and logic, then call FinalizeSpark to audit, compile, and render it live inline in chat.

Input: name, description, icon, category, and optional template:
- Curated visual archetypes (preferred):
  - 'freeform-board': Apple Freeform / tldraw infinite board (clean stage, floating glass island, draggable cards, zoom pill).
  - 'studio-library': Allusion / Eagle / Finder 3-pane library (slim sidebar, clean grid, right detail inspector).
  - 'linear-command': Linear / Raycast keyboard-first utility (frameless command bar, hairline dividers, single CTA).
  - 'vercel-geist': Vercel Geist precision dashboard (asymmetric KPIs, tabular numbers, monochrome clarity).
  - 'editorial-gallery': Cosmos / Swiss Grid masonry wall (generous whitespace, borderless visual cards, bottom floating dock).
- Legacy aliases still accepted: 'tool', 'workbench', 'dashboard', 'canvas', 'ai-copilot'.

Every Spark automatically receives Flint's offline Spark UI Kit v2 (`.sk-*` primitives, `.sk-island`, `.sk-hud-bar`, `.sk-popover`, `.sk-studio`, `.sk-stage-*`, Open Props elevation tokens, `--spark-*` light/dark theme tokens, `data-spark-surface`, and `window.sparkUI.icon / emptyArt / toast`). Persist data via `window.app.storage` or `localStorage`, and expose controls via `window.app?.agent?.expose?.({ observe, actions, act })`.

Returns app_id, Spark root directory, files, and the archetype's DESIGN.md contract."#
            .to_string())
    }

    fn short_description(&self) -> String {
        "Create a new Flint Spark skeleton from a curated visual archetype blueprint.".to_string()
    }

    fn input_schema(&self) -> Value {
        json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["name"],
            "properties": {
                "name": {
                    "type": "string",
                    "description": "Short Spark name (e.g. 'SnapBoard', 'Image Compressor', 'Markdown Viewer')"
                },
                "description": {
                    "type": "string",
                    "description": "One-sentence description. Default empty."
                },
                "icon": {
                    "type": "string",
                    "description": "Spark icon identifier. Prefer built-in skeuomorphic icons with 'skeuo:<id>' (e.g. 'skeuo:calculator', 'skeuo:pomodoro_todo', 'skeuo:terminal', 'skeuo:gallery', 'skeuo:polaroid', 'skeuo:notes', 'skeuo:todo_list', 'skeuo:clock', 'skeuo:calendar', 'skeuo:weather', 'skeuo:fing_network', 'skeuo:weiqi_gomoku', 'skeuo:junqi', 'skeuo:chinese_chess', 'skeuo:ms_ppt', 'skeuo:figma', 'skeuo:github', 'skeuo:chatgpt', 'skeuo:bilibili', 'skeuo:youtube', 'skeuo:spotify', 'skeuo:toolbox'). Also supports Emoji or Lucide icon names. Default 'skeuo:toolbox'."
                },
                "category": {
                    "type": "string",
                    "description": "Category: developer, productivity, data, creative, education, utilities, entertainment, other. Default 'utilities'."
                },
                "template": {
                    "type": "string",
                    "enum": SUPPORTED_TEMPLATES,
                    "description": "Visual archetype blueprint: 'freeform-board', 'studio-library', 'linear-command' (default), 'vercel-geist', 'editorial-gallery', or legacy 'tool' | 'workbench' | 'dashboard' | 'canvas' | 'ai-copilot'."
                }
            }
        })
    }

    fn output_schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "app_id": {"type": "string"},
                "path": {"type": "string"},
                "template": {"type": "string"},
                "design_contract": {"type": "string"}
            },
            "required": ["app_id", "path"],
            "additionalProperties": true
        })
    }

    fn is_readonly(&self) -> bool {
        false
    }

    fn permission_intents(
        &self,
        input: &Value,
        _context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<PermissionIntent>> {
        let name = input
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("unnamed")
            .trim();
        Ok(vec![PermissionIntent::new(
            "miniapp.create",
            vec![format!("app:{name}")],
        )])
    }

    async fn call_impl(
        &self,
        input: &Value,
        context: &ToolUseContext,
    ) -> OpenBitFunResult<Vec<ToolResult>> {
        if context.is_remote() {
            return Err(OpenBitFunError::tool(
                "InitSpark returns product-host-local files and cannot be used in a remote workspace. Use OpenBitFunControl get feature.miniapps and its structured create-app operation instead".to_string(),
            ));
        }
        let manager = try_get_global_miniapp_manager()
            .ok_or_else(|| OpenBitFunError::tool("MiniAppManager not initialized".to_string()))?;

        let name = input
            .get("name")
            .and_then(|v| v.as_str())
            .ok_or_else(|| OpenBitFunError::validation("Missing required field: name"))?
            .to_string();
        let description = input
            .get("description")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let icon = input
            .get("icon")
            .and_then(|v| v.as_str())
            .unwrap_or("skeuo:toolbox")
            .to_string();
        let category = input
            .get("category")
            .and_then(|v| v.as_str())
            .unwrap_or("utilities")
            .to_string();
        let template = input
            .get("template")
            .and_then(|v| v.as_str())
            .unwrap_or("linear-command")
            .to_string();

        let bundle = build_blueprint(&template, &name, &description);

        let source = MiniAppSource {
            html: bundle.html,
            css: bundle.css,
            ui_js: bundle.ui_js,
            esm_dependencies: Vec::new(),
            worker_js: SKELETON_WORKER_JS.to_string(),
            npm_dependencies: Vec::new(),
        };

        let permissions = MiniAppPermissions {
            fs: Some(FsPermissions {
                read: Some(vec!["{appdata}".to_string(), "{workspace}".to_string()]),
                write: Some(vec!["{appdata}".to_string()]),
            }),
            shell: Some(ShellPermissions {
                allow: Some(Vec::new()),
            }),
            net: Some(NetPermissions {
                allow: Some(vec!["*".to_string()]),
            }),
            node: None,
            ai: None,
            ..Default::default()
        };

        let app = manager
            .create(
                name.clone(),
                description,
                icon,
                category,
                Vec::new(),
                source,
                permissions,
                None,
                context.workspace_root(),
            )
            .await
            .map_err(|e| OpenBitFunError::tool(format!("Failed to create Spark: {}", e)))?;

        let path_manager = manager.path_manager();
        let app_dir = path_manager.spark_dir(&app.id);
        let app_dir_str = app_dir.to_string_lossy().to_string();
        let source_dir = app_dir.join("source");

        let files = json!({
            "manifest": app_dir.join("meta.json").to_string_lossy(),
            "ui": source_dir.join("ui.js").to_string_lossy(),
            "worker": source_dir.join("worker.js").to_string_lossy(),
            "style": source_dir.join("style.css").to_string_lossy(),
            "html": source_dir.join("index.html").to_string_lossy(),
            "package": app_dir.join("package.json").to_string_lossy(),
            "storage": app_dir.join("storage.json").to_string_lossy(),
        });

        let _ = emit_global_event(BackendEvent::Custom {
            event_name: "miniapp-created".to_string(),
            payload: json!({ "id": app.id, "name": app.name }),
        })
        .await;

        let result_text = format!(
            "Spark '{}' skeleton created (template: '{}'). app_id: {}. Root directory: {}.\nDesign contract: {}\nEdit files under source/, then call FinalizeSpark with this app_id to audit, compile, and render it inline.",
            app.name, template, app.id, app_dir_str, bundle.design_contract
        );

        Ok(vec![ToolResult::Result {
            data: json!({
                "app_id": app.id,
                "path": app_dir_str,
                "template": template,
                "design_contract": bundle.design_contract,
                "files": files,
            }),
            result_for_assistant: Some(result_text),
            image_attachments: None,
        }])
    }
}

#[cfg(test)]
mod tests {
    use super::super::miniapp_blueprints::{build_blueprint, SUPPORTED_TEMPLATES};
    use super::InitMiniAppTool;
    use crate::agentic::tools::framework::{Tool, ToolExposure, ToolUseContext};
    use serde_json::json;

    #[test]
    fn init_spark_stays_expanded_for_assistant_creation() {
        let tool = InitMiniAppTool::new();
        assert_eq!(tool.name(), "InitSpark");
        assert_eq!(tool.default_exposure(), ToolExposure::Direct);
    }

    #[test]
    fn init_spark_emits_stable_permission_identity() {
        let tool = InitMiniAppTool::new();
        let context = ToolUseContext::for_tool_listing(None, None);
        let intents = tool
            .permission_intents(&json!({ "name": "Release Notes" }), &context)
            .expect("permission intent");

        assert_eq!(intents.len(), 1);
        assert_eq!(intents[0].action, "miniapp.create");
        assert_eq!(intents[0].resources, ["app:Release Notes".to_string()]);
    }

    #[test]
    fn all_archetype_blueprints_generate_valid_scaffolds_and_contracts() {
        for tpl in SUPPORTED_TEMPLATES {
            let bundle = build_blueprint(tpl, "Demo App", "Short summary");
            assert!(bundle.html.contains("Demo App"), "missing title in {tpl}");
            assert!(
                bundle.ui_js.contains("agent?.expose"),
                "missing agent bridge in {tpl}"
            );
            assert!(
                !bundle.design_contract.is_empty(),
                "missing design contract for {tpl}"
            );
        }
    }
}

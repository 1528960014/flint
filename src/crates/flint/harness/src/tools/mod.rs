//! Built-in `KernelTool` implementations provided by `flint-harness`.

pub mod bash;
pub mod exec_command;
pub mod fs_tools;
pub mod interaction_tools;
pub mod read_files;
pub(crate) mod read_files_core;
pub mod research_docs;
pub mod research_notebook;
pub mod run_code;
pub mod search_tools;
pub mod web_fetch;
pub mod web_search;

pub use bash::BashTool;
pub use exec_command::{ExecCommandTool, PREPEND_PATH_DIRS_META_KEY};
pub use fs_tools::{DeleteTool, EditTool, FileStatsTool, LsTool, ReadTool, WriteTool};
pub use interaction_tools::{
    AskUserQuestionTool, TodoItem, TodoListState, TodoStatus, TodoWriteTool,
};
pub use read_files::ReadFilesTool;
pub use research_docs::{InspectImageTool, ReadPdfTool};
pub use research_notebook::ResearchNotebookTool;
pub use run_code::{transpile_ptc_typescript, RunCodeTool, RUN_CODE_TOOL_NAME};
pub use search_tools::{GlobTool, GrepTool};
pub use web_fetch::{EagerWebFetchTool, WebFetchTool};
pub use web_search::WebSearchTool;

use flint_kernel::KernelTool;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;

/// Static metadata snapshot for one built-in `flint-harness` tool.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BuiltinToolCatalogEntry {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
    pub is_readonly: bool,
    pub is_concurrency_safe: bool,
}

/// Canonical list of built-in `flint-harness` tools exposed to host catalogs.
pub fn all_builtin_tools() -> Vec<Arc<dyn KernelTool>> {
    vec![
        Arc::new(ReadTool),
        Arc::new(ReadFilesTool),
        Arc::new(EditTool),
        Arc::new(WriteTool),
        Arc::new(DeleteTool),
        Arc::new(LsTool),
        Arc::new(FileStatsTool),
        Arc::new(GlobTool),
        Arc::new(GrepTool),
        Arc::new(ExecCommandTool),
        Arc::new(BashTool::new("user", "shell")),
        Arc::new(AskUserQuestionTool),
        Arc::new(TodoWriteTool::new(TodoListState::new())),
        Arc::new(WebSearchTool::deferred()),
        Arc::new(WebFetchTool),
        Arc::new(ReadPdfTool::deferred()),
        Arc::new(InspectImageTool::deferred()),
        Arc::new(ResearchNotebookTool::new()),
    ]
}

fn is_builtin_tool_readonly(name: &str) -> bool {
    matches!(
        name,
        "Read"
            | "ReadFiles"
            | "Ls"
            | "FileStats"
            | "Glob"
            | "Grep"
            | "WebSearch"
            | "WebFetch"
            | "ReadPdf"
            | "InspectImage"
            | "ResearchNotebook"
            | "AskUserQuestion"
    )
}

/// Build catalog entries for every built-in `flint-harness` tool.
pub fn all_builtin_tool_entries() -> Vec<BuiltinToolCatalogEntry> {
    let empty = json!({});
    all_builtin_tools()
        .into_iter()
        .map(|tool| {
            let name = tool.name().to_string();
            let is_readonly = is_builtin_tool_readonly(&name);
            let is_concurrency_safe = tool.concurrency_safe(&empty);
            BuiltinToolCatalogEntry {
                name,
                description: tool.description(),
                input_schema: tool.input_schema(),
                is_readonly,
                is_concurrency_safe,
            }
        })
        .collect()
}

/// Names of all built-in `flint-harness` tools.
pub fn builtin_tool_names() -> Vec<String> {
    all_builtin_tools()
        .into_iter()
        .map(|tool| tool.name().to_string())
        .collect()
}

/// Names of all read-only built-in `flint-harness` tools.
pub fn readonly_builtin_tool_names() -> Vec<String> {
    all_builtin_tools()
        .into_iter()
        .map(|tool| tool.name().to_string())
        .filter(|name| is_builtin_tool_readonly(name))
        .collect()
}

/// Look up a built-in `flint-harness` tool by exact name.
pub fn find_builtin_tool(name: &str) -> Option<Arc<dyn KernelTool>> {
    all_builtin_tools()
        .into_iter()
        .find(|tool| tool.name() == name)
}

#[cfg(test)]
mod catalog_tests {
    use super::*;

    #[test]
    fn builtin_catalog_lists_core_tools_and_classifies_readonly_correctly() {
        let entries = all_builtin_tool_entries();
        assert!(!entries.is_empty());
        let readonly = readonly_builtin_tool_names();
        assert!(readonly.iter().any(|n| n == "Read"));
        assert!(readonly.iter().any(|n| n == "Grep"));
        assert!(readonly.iter().any(|n| n == "Glob"));
        assert!(!readonly.iter().any(|n| n == "Edit"));
        assert!(!readonly.iter().any(|n| n == "Write"));
        assert!(!readonly.iter().any(|n| n == "ExecCommand"));
        assert!(find_builtin_tool("Read").is_some());
        assert!(find_builtin_tool("NonExistentTool").is_none());
    }
}

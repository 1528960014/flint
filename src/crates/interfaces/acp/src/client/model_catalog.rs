use std::process::Stdio;
use std::time::Duration;

use openbitfun_core::util::errors::{OpenBitFunError, OpenBitFunResult};
use openbitfun_core::util::process_manager::create_tokio_command;
use serde::Deserialize;

use super::config::AcpClientConfig;
use super::requirements::{apply_command_environment, resolve_configured_command};
use super::session_options::AcpSessionModelOption;

#[derive(Deserialize)]
struct OmpCatalog {
    models: Vec<OmpModel>,
}

#[derive(Deserialize)]
struct OmpModel {
    provider: String,
    selector: String,
    name: String,
    #[serde(default)]
    reasoning: Option<bool>,
    #[serde(default)]
    thinking: Option<Vec<String>>,
    #[serde(default, rename = "contextWindow")]
    context_window: Option<u64>,
}

fn omp_model_efforts(reasoning: Option<bool>, thinking: Option<&[String]>) -> Option<Vec<String>> {
    if reasoning == Some(false) {
        return None;
    }
    // The discovery command is not a session. Do not invent off/auto or rewrite
    // opaque values; only a live session can offer additional config options.
    let mut ids = Vec::new();
    for id in thinking? {
        if !id.trim().is_empty() && !ids.contains(id) {
            ids.push(id.clone());
        }
    }
    (!ids.is_empty()).then_some(ids)
}

// Let OMP load its effective model catalog (models.yml, configured providers,
// and extensions) rather than duplicating its configuration and auth rules.
pub(super) async fn list_omp_models(
    config: &AcpClientConfig,
) -> OpenBitFunResult<Vec<AcpSessionModelOption>> {
    let program = resolve_configured_command(&config.command, &config.env);
    let mut command = create_tokio_command(&program);
    command
        .args(["models", "ls", "--json"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    apply_command_environment(&mut command, Some(&config.env));
    let output = tokio::time::timeout(Duration::from_secs(20), command.output())
        .await
        .map_err(|_| OpenBitFunError::service("OMP model discovery timed out"))?
        .map_err(|error| {
            OpenBitFunError::service(format!("Could not run OMP model discovery: {error}"))
        })?;
    if !output.status.success() {
        return Err(OpenBitFunError::service(format!(
            "OMP model discovery failed: {}",
            output.status
        )));
    }
    parse_omp_models(&output.stdout)
}

fn parse_omp_models(output: &[u8]) -> OpenBitFunResult<Vec<AcpSessionModelOption>> {
    let OmpCatalog { models } = serde_json::from_slice(output)
        .map_err(|error| OpenBitFunError::service(format!("Invalid OMP model catalog: {error}")))?;
    Ok(models
        .into_iter()
        .map(|model| AcpSessionModelOption {
            supported_reasoning_efforts: omp_model_efforts(
                model.reasoning,
                model.thinking.as_deref(),
            ),
            context_window: model.context_window.filter(|&w| w > 0),
            id: model.selector,
            name: model.name,
            provider_name: Some(model.provider),
            description: None,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_omp_selectors_and_provider_groups_for_duplicate_model_ids() {
        let models = parse_omp_models(
            br#"{"models":[
            {"provider":"111","id":"shared","selector":"111/shared","name":"One Eleven","reasoning":true,"thinking":["low","medium","high","xhigh","max"]},
            {"provider":"provider-a","id":"shared","selector":"provider-a/shared","name":"Provider A","reasoning":true,"thinking":["off","low","high","max","auto"]},
            {"provider":"plain","id":"plain","selector":"plain/plain","name":"Plain","reasoning":false,"thinking":["low","high"]}
        ]}"#,
        )
        .unwrap();
        assert_eq!(models[0].id, "111/shared");
        assert_eq!(models[0].name, "One Eleven");
        assert_eq!(
            models[0].supported_reasoning_efforts.as_deref(),
            Some(
                &[
                    "low".to_string(),
                    "medium".to_string(),
                    "high".to_string(),
                    "xhigh".to_string(),
                    "max".to_string(),
                ][..]
            )
        );
        assert_eq!(models[1].id, "provider-a/shared");
        assert_eq!(models[1].provider_name.as_deref(), Some("provider-a"));
        assert_eq!(
            models[1].supported_reasoning_efforts.as_deref(),
            Some(
                &[
                    "off".to_string(),
                    "low".to_string(),
                    "high".to_string(),
                    "max".to_string(),
                    "auto".to_string(),
                ][..]
            )
        );
        assert_eq!(models[2].supported_reasoning_efforts, None);
    }
}

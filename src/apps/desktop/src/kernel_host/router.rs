//! `SessionEngineRouter` — Phase 4 default cutover routing between `flint-kernel` and the
//! legacy `ConversationCoordinator`, with instant config/env rollback.

use std::env;

/// Target execution engine selected for an incoming dialog turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineRoute {
    FlintKernel { preset_id: String },
    Legacy { reason: &'static str },
}

/// Pure input snapshot used to decide engine routing deterministically (easily unit-tested).
#[derive(Debug, Clone)]
pub struct RouteDecisionInput<'a> {
    pub agent_type: &'a str,
    pub workspace_path: Option<&'a str>,
    pub config_use_flint_kernel: bool,
    pub env_override: Option<EnvEngineOverride>,
    pub already_open_in_kernel: bool,
    pub active_legacy_turn: bool,
    pub requested_preset_override: Option<&'a str>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvEngineOverride {
    ForceKernel,
    ForceLegacy,
}

impl EnvEngineOverride {
    /// Inspect process environment variables for an explicit engine override:
    /// - `FLINT_KERNEL_LEGACY_FALLBACK=1|true|yes` -> `ForceLegacy`
    /// - `FLINT_EXECUTION_ENGINE=legacy|openbitfun` -> `ForceLegacy`
    /// - `FLINT_EXECUTION_ENGINE=kernel|flint` -> `ForceKernel`
    pub fn from_process_env() -> Option<Self> {
        if let Ok(raw) = env::var("FLINT_KERNEL_LEGACY_FALLBACK") {
            let norm = raw.trim().to_ascii_lowercase();
            if matches!(norm.as_str(), "1" | "true" | "yes" | "on") {
                return Some(Self::ForceLegacy);
            }
        }
        if let Ok(raw) = env::var("FLINT_EXECUTION_ENGINE") {
            let norm = raw.trim().to_ascii_lowercase();
            match norm.as_str() {
                "legacy" | "openbitfun" | "old" => return Some(Self::ForceLegacy),
                "kernel" | "flint" | "flint-kernel" => return Some(Self::ForceKernel),
                _ => {}
            }
        }
        None
    }
}

pub struct SessionEngineRouter;

impl SessionEngineRouter {
    /// Resolve whether a dialog turn should execute on `flint-kernel` (Phase 4 default) or fall
    /// back to the legacy `ConversationCoordinator`.
    pub fn resolve(input: &RouteDecisionInput<'_>) -> EngineRoute {
        // 1. Instant rollback via environment variable always wins.
        if matches!(input.env_override, Some(EnvEngineOverride::ForceLegacy)) {
            return EngineRoute::Legacy {
                reason: "env_legacy_fallback",
            };
        }

        // 2. Runtime config opt-out (`ai.use_flint_kernel = false`) unless env forces kernel.
        if !input.config_use_flint_kernel
            && !matches!(input.env_override, Some(EnvEngineOverride::ForceKernel))
        {
            return EngineRoute::Legacy {
                reason: "config_disabled",
            };
        }

        // 3. Do not hijack a session currently executing a live legacy turn.
        if input.active_legacy_turn && !input.already_open_in_kernel {
            return EngineRoute::Legacy {
                reason: "active_legacy_turn",
            };
        }

        // 4. External ACP sessions stay on the ACP client bridge.
        let trimmed_agent = input.agent_type.trim();
        let lower = trimmed_agent.to_ascii_lowercase();
        if lower.starts_with("acp:") {
            return EngineRoute::Legacy {
                reason: "external_acp",
            };
        }

        // 5. Require a workspace path so `WorkspacePort` has an authoritative root.
        let has_workspace = input
            .workspace_path
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if !has_workspace {
            return EngineRoute::Legacy {
                reason: "missing_workspace_path",
            };
        }

        // 6. Map canonical native agent types / explicit kernel presets to Preset IDs.
        let mapped_preset = Self::map_agent_type_to_preset(trimmed_agent);
        let preset_id = if let Some(ov) = input
            .requested_preset_override
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if mapped_preset.is_some() || input.already_open_in_kernel {
                Some(ov.to_string())
            } else {
                None
            }
        } else {
            mapped_preset
        };

        match preset_id {
            Some(preset_id) => EngineRoute::FlintKernel { preset_id },
            None if input.already_open_in_kernel => EngineRoute::FlintKernel {
                preset_id: "standard".to_string(),
            },
            None => EngineRoute::Legacy {
                reason: "specialized_legacy_agent",
            },
        }
    }

    pub fn map_agent_type_to_preset(agent_type: &str) -> Option<String> {
        let trimmed = agent_type.trim();
        let lower = trimmed.to_ascii_lowercase();

        if let Some(slug) = lower
            .strip_prefix("kernel:")
            .or_else(|| lower.strip_prefix("flint:"))
        {
            let clean = slug.trim();
            return Some(if clean.is_empty() {
                "standard".to_string()
            } else {
                // Align retired-mode normalization with the daemon's `map_agent_type_to_preset`.
                match clean {
                    "plan" | "architect" => "plan".to_string(),
                    "autopilot" | "goal" | "verify" => "autopilot".to_string(),
                    "code" | "ptc" | "debug" | "swarm" | "orchestrate" | "orchestrator"
                    | "creator" => "standard".to_string(),
                    _ => clean.to_string(),
                }
            });
        }

        match lower.as_str() {
            "" | "standard" | "claw" | "flint" | "builtin" | "kernel" => {
                Some("standard".to_string())
            }
            "freehand" => Some("freehand".to_string()),
            "verify" => Some("autopilot".to_string()),
            "code" | "ptc" | "creator" => Some("standard".to_string()),
            "research" => Some("research".to_string()),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_standard_claw_and_freehand_to_flint_kernel() {
        for (agent, expected_preset) in [
            ("Standard", "standard"),
            ("Claw", "standard"),
            ("freehand", "freehand"),
            ("kernel:code", "standard"),
            ("flint:verify", "autopilot"),
            ("kernel:research", "research"),
            ("kernel:rust-auditor", "rust-auditor"),
        ] {
            let route = SessionEngineRouter::resolve(&RouteDecisionInput {
                agent_type: agent,
                workspace_path: Some("/repo"),
                config_use_flint_kernel: true,
                env_override: None,
                already_open_in_kernel: false,
                active_legacy_turn: false,
                requested_preset_override: None,
            });
            assert_eq!(
                route,
                EngineRoute::FlintKernel {
                    preset_id: expected_preset.to_string()
                },
                "agent={agent}"
            );
        }
    }

    #[test]
    fn respects_env_and_config_legacy_rollback_and_exclusions() {
        // Env rollback wins even when config is enabled.
        assert_eq!(
            SessionEngineRouter::resolve(&RouteDecisionInput {
                agent_type: "Standard",
                workspace_path: Some("/repo"),
                config_use_flint_kernel: true,
                env_override: Some(EnvEngineOverride::ForceLegacy),
                already_open_in_kernel: true,
                active_legacy_turn: false,
                requested_preset_override: None,
            }),
            EngineRoute::Legacy {
                reason: "env_legacy_fallback"
            }
        );

        // Config opt-out rolls back cleanly.
        assert_eq!(
            SessionEngineRouter::resolve(&RouteDecisionInput {
                agent_type: "Standard",
                workspace_path: Some("/repo"),
                config_use_flint_kernel: false,
                env_override: None,
                already_open_in_kernel: false,
                active_legacy_turn: false,
                requested_preset_override: None,
            }),
            EngineRoute::Legacy {
                reason: "config_disabled"
            }
        );

        // External ACP and specialized legacy agents stay off kernel.
        assert_eq!(
            SessionEngineRouter::resolve(&RouteDecisionInput {
                agent_type: "acp:antigravity",
                workspace_path: Some("/repo"),
                config_use_flint_kernel: true,
                env_override: None,
                already_open_in_kernel: false,
                active_legacy_turn: false,
                requested_preset_override: None,
            }),
            EngineRoute::Legacy {
                reason: "external_acp"
            }
        );
        assert_eq!(
            SessionEngineRouter::resolve(&RouteDecisionInput {
                agent_type: "DeepReview",
                workspace_path: Some("/repo"),
                config_use_flint_kernel: true,
                env_override: None,
                already_open_in_kernel: false,
                active_legacy_turn: false,
                requested_preset_override: None,
            }),
            EngineRoute::Legacy {
                reason: "specialized_legacy_agent"
            }
        );
    }
}

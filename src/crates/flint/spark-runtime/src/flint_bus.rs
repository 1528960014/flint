//! Flint bus authorization for Spark capability calls.
//!
//! The bus exposes only the capabilities a Spark can actually invoke. A grant
//! is derived from the manifest permission set at load time; callers check the
//! concrete bus capability before reading or mutating Flint items, subscribing
//! to workspace events, or running a scheduled task. Unknown declared strings
//! fail closed instead of being ignored.

use super::types::SparkPermission;
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum FlintBusCapability {
    #[serde(rename = "items.read")]
    ItemsRead,
    #[serde(rename = "items.write")]
    ItemsWrite,
    #[serde(rename = "workspace.read")]
    WorkspaceRead,
    #[serde(rename = "workspace.subscribe")]
    WorkspaceSubscribe,
    #[serde(rename = "schedule.run")]
    ScheduleRun,
}

impl FlintBusCapability {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ItemsRead => "items.read",
            Self::ItemsWrite => "items.write",
            Self::WorkspaceRead => "workspace.read",
            Self::WorkspaceSubscribe => "workspace.subscribe",
            Self::ScheduleRun => "schedule.run",
        }
    }

    pub const fn required_permission(self) -> SparkPermission {
        match self {
            Self::ItemsRead | Self::ItemsWrite => SparkPermission::FlintItems,
            Self::WorkspaceRead | Self::WorkspaceSubscribe => SparkPermission::FlintWorkspace,
            Self::ScheduleRun => SparkPermission::Schedule,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlintBusGrant {
    pub capability: FlintBusCapability,
    pub permission: SparkPermission,
}

#[derive(Debug, thiserror::Error)]
pub enum FlintBusError {
    #[error("spark permission {0} is not recognized")]
    UnknownPermission(String),

    #[error("flint bus capability {capability} requires permission {required}")]
    PermissionDenied {
        capability: &'static str,
        required: SparkPermission,
    },
}

/// Authorization set built once from a Spark manifest.
#[derive(Debug, Clone, Default)]
pub struct FlintBusPermissionChecker {
    granted: BTreeSet<SparkPermission>,
}

impl FlintBusPermissionChecker {
    pub fn from_permissions(permissions: &[SparkPermission]) -> Self {
        Self {
            granted: permissions.iter().copied().collect(),
        }
    }

    pub fn from_declared(declared: &[String]) -> Result<Self, FlintBusError> {
        let mut granted = BTreeSet::new();
        for value in declared {
            let permission = SparkPermission::parse(value)
                .ok_or_else(|| FlintBusError::UnknownPermission(value.clone()))?;
            granted.insert(permission);
        }
        Ok(Self { granted })
    }

    pub fn granted(&self) -> &BTreeSet<SparkPermission> {
        &self.granted
    }

    pub fn has_permission(&self, permission: SparkPermission) -> bool {
        self.granted.contains(&permission)
    }

    pub fn check(&self, capability: FlintBusCapability) -> Result<FlintBusGrant, FlintBusError> {
        let permission = capability.required_permission();
        if self.granted.contains(&permission) {
            Ok(FlintBusGrant {
                capability,
                permission,
            })
        } else {
            Err(FlintBusError::PermissionDenied {
                capability: capability.as_str(),
                required: permission,
            })
        }
    }

    pub fn check_all(&self, capabilities: &[FlintBusCapability]) -> Result<(), FlintBusError> {
        for capability in capabilities {
            self.check(*capability)?;
        }
        Ok(())
    }

    pub fn is_allowed(&self, capability: FlintBusCapability) -> bool {
        self.has_permission(capability.required_permission())
    }
}

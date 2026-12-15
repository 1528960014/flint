//! Flint bus authorization for Spark capability calls.
//!
//! The bus exposes only the capabilities a Spark can actually invoke. A grant
//! is derived from the manifest permission set at load time; callers check the
//! concrete bus capability before reading or mutating Flint items, subscribing
//! to workspace events, or running a scheduled task. Unknown declared strings
//! fail closed instead of being ignored.

use super::model::SparkPermissions;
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

    #[error("unknown flint bus method: {0}")]
    UnknownMethod(String),

    #[error("flint bus capability {capability} requires permission {required}")]
    PermissionDenied {
        capability: &'static str,
        required: SparkPermission,
    },
}

/// Alias highlighting its role as the fail-closed runtime gate for Flint Bus calls.
pub type FlintBusAuthorizer = FlintBusPermissionChecker;

/// Maps a concrete Flint Bus RPC method (`bus.*`) to its required capability.
/// Unknown methods fail closed.
pub fn required_capability_for_bus_method(
    method: &str,
) -> Result<FlintBusCapability, FlintBusError> {
    match method.trim() {
        "bus.items.read" | "bus.items.list" | "bus.items.get" => Ok(FlintBusCapability::ItemsRead),
        "bus.items.write" | "bus.items.create" | "bus.items.update" | "bus.items.comment"
        | "bus.items.close" => Ok(FlintBusCapability::ItemsWrite),
        "bus.workspace.read" | "bus.workspace.active" | "bus.workspace.list" => {
            Ok(FlintBusCapability::WorkspaceRead)
        }
        "bus.workspace.subscribe" | "bus.workspace.unsubscribe" => {
            Ok(FlintBusCapability::WorkspaceSubscribe)
        }
        "bus.schedule.register"
        | "bus.schedule.list"
        | "bus.schedule.pause"
        | "bus.schedule.resume"
        | "bus.schedule.cancel"
        | "bus.schedule.trigger" => Ok(FlintBusCapability::ScheduleRun),
        other => Err(FlintBusError::UnknownMethod(other.to_string())),
    }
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

    pub fn from_spark_permissions(perms: &SparkPermissions) -> Self {
        let mut granted = BTreeSet::new();
        if perms.fs.as_ref().is_some_and(|fs| {
            fs.read.as_ref().is_some_and(|v| !v.is_empty())
                || fs.write.as_ref().is_some_and(|v| !v.is_empty())
        }) {
            granted.insert(SparkPermission::Fs);
        }
        if perms
            .shell
            .as_ref()
            .and_then(|shell| shell.allow.as_ref())
            .is_some_and(|allow| !allow.is_empty())
        {
            granted.insert(SparkPermission::Shell);
        }
        if perms
            .net
            .as_ref()
            .and_then(|net| net.allow.as_ref())
            .is_some_and(|allow| !allow.is_empty())
        {
            granted.insert(SparkPermission::Net);
        }
        if perms.db == Some(true) {
            granted.insert(SparkPermission::Db);
        }
        if perms.flint_items == Some(true) {
            granted.insert(SparkPermission::FlintItems);
        }
        if perms.flint_workspace == Some(true) {
            granted.insert(SparkPermission::FlintWorkspace);
        }
        if perms.schedule == Some(true) {
            granted.insert(SparkPermission::Schedule);
        }
        Self { granted }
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

    pub fn authorize_method(&self, method: &str) -> Result<FlintBusGrant, FlintBusError> {
        let capability = required_capability_for_bus_method(method)?;
        self.check(capability)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fail_closed_method_authorization_covers_all_bus_domains() {
        let empty = FlintBusAuthorizer::default();
        assert!(matches!(
            empty.authorize_method("bus.items.read"),
            Err(FlintBusError::PermissionDenied {
                capability: "items.read",
                required: SparkPermission::FlintItems
            })
        ));
        assert!(matches!(
            empty.authorize_method("bus.workspace.subscribe"),
            Err(FlintBusError::PermissionDenied {
                capability: "workspace.subscribe",
                required: SparkPermission::FlintWorkspace
            })
        ));
        assert!(matches!(
            empty.authorize_method("bus.schedule.register"),
            Err(FlintBusError::PermissionDenied {
                capability: "schedule.run",
                required: SparkPermission::Schedule
            })
        ));
        assert!(matches!(
            empty.authorize_method("bus.unknown.op"),
            Err(FlintBusError::UnknownMethod(_))
        ));

        let perms = SparkPermissions {
            flint_items: Some(true),
            schedule: Some(true),
            ..Default::default()
        };
        let auth = FlintBusAuthorizer::from_spark_permissions(&perms);
        assert_eq!(
            auth.authorize_method("bus.items.create")
                .unwrap()
                .capability,
            FlintBusCapability::ItemsWrite
        );
        assert_eq!(
            auth.authorize_method("bus.schedule.list")
                .unwrap()
                .capability,
            FlintBusCapability::ScheduleRun
        );
        assert!(auth.authorize_method("bus.workspace.read").is_err());
    }
}

//! CRUD facade over [`AutomationStore`].

use chrono::Utc;
use uuid::Uuid;

use super::store::AutomationStore;
use super::types::{
    error_codes, Automation, AutomationError, AutomationInput, AutomationRun, AutomationView,
};

#[derive(Debug, Clone)]
pub struct AutomationService {
    store: AutomationStore,
}

impl AutomationService {
    pub fn new(store: AutomationStore) -> Self {
        Self { store }
    }

    pub fn product() -> Result<Self, AutomationError> {
        AutomationStore::product()
            .map(Self::new)
            .map_err(|error| AutomationError::store(error))
    }

    pub fn store(&self) -> &AutomationStore {
        &self.store
    }

    pub fn create(&self, input: AutomationInput) -> Result<AutomationView, AutomationError> {
        let now_ms = Utc::now().timestamp_millis();
        let automation = Automation::from_input(Uuid::new_v4().to_string(), input, now_ms)?;
        self.ensure_webhook_path_free(&automation, None)?;
        self.store
            .upsert(&automation)
            .map_err(|error| AutomationError::store(error))?;
        Ok(automation.view())
    }

    /// Full-replacement update; `enabled` comes from the input like create.
    pub fn update(
        &self,
        id: &str,
        input: AutomationInput,
    ) -> Result<AutomationView, AutomationError> {
        let mut automation = self
            .store
            .get(id)
            .map_err(|error| AutomationError::store(error))?
            .ok_or_else(|| AutomationError::not_found(id))?;
        automation.apply_input(input, Utc::now().timestamp_millis())?;
        self.ensure_webhook_path_free(&automation, Some(id))?;
        self.store
            .upsert(&automation)
            .map_err(|error| AutomationError::store(error))?;
        Ok(automation.view())
    }

    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<AutomationView, AutomationError> {
        let changed = self
            .store
            .update_enabled(id, enabled, Utc::now().timestamp_millis())
            .map_err(|error| AutomationError::store(error))?;
        if !changed {
            return Err(AutomationError::not_found(id));
        }
        self.get(id)
    }

    pub fn get(&self, id: &str) -> Result<AutomationView, AutomationError> {
        self.automation(id).map(|automation| automation.view())
    }

    pub fn automation(&self, id: &str) -> Result<Automation, AutomationError> {
        self.store
            .get(id)
            .map_err(|error| AutomationError::store(error))?
            .ok_or_else(|| AutomationError::not_found(id))
    }

    pub fn list(&self) -> Result<Vec<AutomationView>, AutomationError> {
        self.store
            .list()
            .map(|automations| automations.iter().map(Automation::view).collect())
            .map_err(|error| AutomationError::store(error))
    }

    pub fn delete(&self, id: &str) -> Result<bool, AutomationError> {
        self.store
            .delete(id)
            .map_err(|error| AutomationError::store(error))
    }

    pub fn runs(
        &self,
        id: &str,
        limit: Option<u32>,
    ) -> Result<Vec<AutomationRun>, AutomationError> {
        self.automation(id)?;
        self.store
            .runs(id, limit)
            .map_err(|error| AutomationError::store(error))
    }

    fn ensure_webhook_path_free(
        &self,
        candidate: &Automation,
        exclude: Option<&str>,
    ) -> Result<(), AutomationError> {
        let Some(path) = candidate.webhook_path() else {
            return Ok(());
        };
        let automations = self
            .store
            .list()
            .map_err(|error| AutomationError::store(error))?;
        let conflict = automations
            .iter()
            .filter(|automation| Some(automation.id.as_str()) != exclude)
            .any(|automation| automation.webhook_path() == Some(path));
        if conflict {
            return Err(AutomationError::invalid(
                error_codes::WEBHOOK_PATH_CONFLICT,
                format!("webhook path is already used by another automation: {path}"),
            ));
        }
        Ok(())
    }
}

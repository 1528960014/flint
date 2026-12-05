/**
 * Session-level model & reasoning override store (Arc Round 6 `supertab*Override` pattern).
 *
 * Strictly separates:
 * - Catalog defaults (owned by provider/config layer)
 * - Per-session overrides (`modelNameOverride`, `temperatureOverride`,
 *   `reasoningEffortOverride`, `reasoningVerbosityOverride`)
 *
 * Splits reasoning into two orthogonal axes: Effort ("how long to think")
 * and Verbosity ("how detailed to respond").
 */

import { create } from 'zustand';
import { recordDiagnosticAction } from '@/infrastructure/diagnostics';

export type ReasoningEffortLevel = 'none' | 'low' | 'medium' | 'high' | 'max';
export type ReasoningVerbosityLevel = 'concise' | 'balanced' | 'detailed';

export interface CatalogModelDefaults {
  modelName: string;
  temperature: number;
  reasoningEffort: ReasoningEffortLevel;
  reasoningVerbosity: ReasoningVerbosityLevel;
  maxOutputTokens?: number;
}

export interface SessionModelOverrides {
  modelNameOverride?: string;
  temperatureOverride?: number;
  reasoningEffortOverride?: ReasoningEffortLevel;
  reasoningVerbosityOverride?: ReasoningVerbosityLevel;
  maxOutputTokensOverride?: number;
}

export interface EffectiveModelConfig extends CatalogModelDefaults {
  hasAnyOverride: boolean;
  overriddenFields: Array<keyof SessionModelOverrides>;
}

export function resolveEffectiveModelConfig(
  defaults: CatalogModelDefaults,
  overrides?: SessionModelOverrides,
): EffectiveModelConfig {
  const overriddenFields: Array<keyof SessionModelOverrides> = [];
  if (!overrides) {
    return { ...defaults, hasAnyOverride: false, overriddenFields };
  }

  if (overrides.modelNameOverride !== undefined) overriddenFields.push('modelNameOverride');
  if (overrides.temperatureOverride !== undefined) overriddenFields.push('temperatureOverride');
  if (overrides.reasoningEffortOverride !== undefined) {
    overriddenFields.push('reasoningEffortOverride');
  }
  if (overrides.reasoningVerbosityOverride !== undefined) {
    overriddenFields.push('reasoningVerbosityOverride');
  }
  if (overrides.maxOutputTokensOverride !== undefined) {
    overriddenFields.push('maxOutputTokensOverride');
  }

  return {
    modelName: overrides.modelNameOverride ?? defaults.modelName,
    temperature: overrides.temperatureOverride ?? defaults.temperature,
    reasoningEffort: overrides.reasoningEffortOverride ?? defaults.reasoningEffort,
    reasoningVerbosity: overrides.reasoningVerbosityOverride ?? defaults.reasoningVerbosity,
    maxOutputTokens: overrides.maxOutputTokensOverride ?? defaults.maxOutputTokens,
    hasAnyOverride: overriddenFields.length > 0,
    overriddenFields,
  };
}

interface SessionModelOverrideStoreState {
  overridesBySession: Record<string, SessionModelOverrides>;
  setSessionOverride: (sessionId: string, patch: SessionModelOverrides) => void;
  clearSessionOverrideField: (sessionId: string, field: keyof SessionModelOverrides) => void;
  clearSessionOverrides: (sessionId: string) => void;
  resetForTests: () => void;
}

export const useSessionModelOverrideStore = create<SessionModelOverrideStoreState>((set) => ({
  overridesBySession: {},

  setSessionOverride(sessionId, patch) {
    recordDiagnosticAction('input', 'model_override_set', `${sessionId}:${Object.keys(patch).join(',')}`);
    set((state) => ({
      overridesBySession: {
        ...state.overridesBySession,
        [sessionId]: {
          ...state.overridesBySession[sessionId],
          ...patch,
        },
      },
    }));
  },

  clearSessionOverrideField(sessionId, field) {
    set((state) => {
      const existing = state.overridesBySession[sessionId];
      if (!existing || existing[field] === undefined) return state;
      const nextSession = { ...existing };
      delete nextSession[field];
      const nextMap = { ...state.overridesBySession };
      if (Object.keys(nextSession).length === 0) {
        delete nextMap[sessionId];
      } else {
        nextMap[sessionId] = nextSession;
      }
      return { overridesBySession: nextMap };
    });
  },

  clearSessionOverrides(sessionId) {
    set((state) => {
      if (!state.overridesBySession[sessionId]) return state;
      const next = { ...state.overridesBySession };
      delete next[sessionId];
      return { overridesBySession: next };
    });
  },

  resetForTests() {
    set({ overridesBySession: {} });
  },
}));

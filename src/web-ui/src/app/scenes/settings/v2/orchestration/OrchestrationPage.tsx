import { useCallback, useEffect, useState } from 'react';
import { Button, Input } from '@openbitfun/ui';
import { Bot } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSceneStore } from '@/app/stores/sceneStore';
import { ConfigLoadingState, ConfigRetryState } from '@/infrastructure/config/components/common';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import SubagentModelOverrideSection from '../../pages/ai/SubagentModelOverrideSection';
import ReviewCapacitySection from '../../pages/ai/ReviewCapacitySection';
import ToolJsonRepairSection from '../../pages/ai/ToolJsonRepairSection';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { parseStrictInteger, useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { openHome, useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRow, SettingsRowGroup, SettingsSubPage } from '../primitives';
import { ChiefGroup } from './ChiefGroup';
import { orchestrationCopy } from './copy';

const DEFAULT_MAX_ROUNDS = 128;
const DEFAULT_SUBAGENT_CONCURRENCY = 4;
const SUBAGENT_CONCURRENCY_CAP = 16;
export const SUBAGENT_MODELS_SUBPAGE = 'subagent-models';

function BudgetAndSubagents({ onOpenModels }: { onOpenModels: () => void }) {
  const { i18n } = useTranslation('settings');
  const { t: tRuntime } = useTranslation('settings/runtime');
  const copy = orchestrationCopy(i18n?.language);
  const seed = useConfigSeed(['ai.max_rounds', 'ai.subagent_max_concurrency']);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>(seed.loaded ? 'ready' : 'loading');
  const [rounds, setRounds] = useState<number>(() => {
    const v = seed.get<number | null>('ai.max_rounds', null);
    return typeof v === 'number' && v >= 1 ? Math.round(v) : DEFAULT_MAX_ROUNDS;
  });
  const [concurrency, setConcurrency] = useState<number>(() => {
    const v = seed.get<number | null>('ai.subagent_max_concurrency', null);
    return typeof v === 'number' && Number.isFinite(v)
      ? Math.min(SUBAGENT_CONCURRENCY_CAP, Math.max(1, Math.round(v)))
      : DEFAULT_SUBAGENT_CONCURRENCY;
  });
  const [clampedFrom, setClampedFrom] = useState<number | null>(() => {
    const v = seed.get<number | null>('ai.subagent_max_concurrency', null);
    return typeof v === 'number' && Number.isFinite(v) && Math.round(v) > SUBAGENT_CONCURRENCY_CAP
      ? Math.round(v)
      : null;
  });

  const load = useCallback(async () => {
    const scope = getActiveSurfaceScope();
    setStatus('loading');
    try {
      const [r, c] = await Promise.all([
        configManager.getOptionalConfig<number>('ai.max_rounds'),
        configManager.getOptionalConfig<number>('ai.subagent_max_concurrency'),
      ]);
      if (!scope.isCurrent()) return;
      setRounds(typeof r === 'number' && r >= 1 ? Math.round(r) : DEFAULT_MAX_ROUNDS);
      if (typeof c === 'number' && Number.isFinite(c)) {
        const rounded = Math.round(c);
        setConcurrency(Math.min(SUBAGENT_CONCURRENCY_CAP, Math.max(1, rounded)));
        setClampedFrom(rounded > SUBAGENT_CONCURRENCY_CAP ? rounded : null);
      } else {
        setConcurrency(DEFAULT_SUBAGENT_CONCURRENCY);
        setClampedFrom(null);
      }
      setStatus('ready');
    } catch {
      if (scope.isCurrent()) setStatus('error');
    }
  }, []);

  useEffect(() => { if (!seed.loaded) void load(); }, [load, seed.loaded]);

  const roundsDraft = useBlurCommitDraft({
    value: String(rounds),
    validate: text => (parseStrictInteger(text, 1, 500) === null ? '1–500' : null),
    onCommit: async text => {
      const next = parseStrictInteger(text, 1, 500);
      if (next === null) throw new Error('1–500');
      await configManager.setConfig('ai.max_rounds', next);
      setRounds(next);
    },
  });

  const concurrencyDraft = useBlurCommitDraft({
    value: String(concurrency),
    validate: text => (parseStrictInteger(text, 1, SUBAGENT_CONCURRENCY_CAP) === null ? `1–${SUBAGENT_CONCURRENCY_CAP}` : null),
    onCommit: async text => {
      const next = parseStrictInteger(text, 1, SUBAGENT_CONCURRENCY_CAP);
      if (next === null) throw new Error(`1–${SUBAGENT_CONCURRENCY_CAP}`);
      await configManager.setConfig('ai.subagent_max_concurrency', next);
      setConcurrency(next);
      setClampedFrom(null);
    },
  });

  if (status === 'loading') return <ConfigLoadingState label={tRuntime('loading.text')} rows={2} />;
  if (status === 'error') {
    return <ConfigRetryState message={tRuntime('loading.failed')} retryLabel={tRuntime('loading.retry')} onRetry={() => void load()} />;
  }

  return (
    <>
      <div id="settings-section-execution-budget">
        <SettingsRowGroup title={copy.budgetGroup}>
          <SettingsRow
            id="execution-budget"
            title={copy.maxRounds}
            description={copy.maxRoundsDesc}
            width="input"
            policy="next_session"
            feedback={{
              saved: roundsDraft.saved, pending: roundsDraft.pending, error: roundsDraft.error, retry: roundsDraft.retry,
            }}
          >
            <Input {...roundsDraft.inputProps} size="sm" inputMode="numeric" aria-label={copy.maxRounds} disabled={roundsDraft.pending} />
          </SettingsRow>
        </SettingsRowGroup>
      </div>

      <div id="settings-section-subagents">
        <SettingsRowGroup title={copy.subagentsGroup}>
          <SettingsRow
            id="subagents"
            title={copy.maxConcurrency}
            description={clampedFrom !== null
              ? `${copy.maxConcurrencyDesc} · ${copy.clampedNote(clampedFrom, SUBAGENT_CONCURRENCY_CAP)}`
              : copy.maxConcurrencyDesc}
            width="input"
            policy="restart_required"
            feedback={{
              saved: concurrencyDraft.saved, pending: concurrencyDraft.pending, error: concurrencyDraft.error, retry: concurrencyDraft.retry,
            }}
          >
            <Input {...concurrencyDraft.inputProps} size="sm" inputMode="numeric" aria-label={copy.maxConcurrency} disabled={concurrencyDraft.pending} />
          </SettingsRow>
          <SettingsDrillRow
            id="subagents.models"
            title={copy.subagentModelsTitle}
            summary={copy.subagentModelsDesc}
            icon={<Bot size={16} aria-hidden="true" />}
            onClick={onOpenModels}
          />
        </SettingsRowGroup>
      </div>
    </>
  );
}

export default function OrchestrationPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const copy = orchestrationCopy(i18n?.language);
  const navLabels = labels(i18n?.language);
  const route = useRoute();

  const openModels = useCallback(() => {
    useSettingsStore.getState().openDestination(
      { pageId: 'ai.execution' },
      getInteractionMotion(),
      { subPage: SUBAGENT_MODELS_SUBPAGE, rowId: 'subagents.models' },
    );
  }, []);

  if (route.subPage === SUBAGENT_MODELS_SUBPAGE) {
    return (
      <SettingsSubPage parent={navLabels.orchestration} onBack={() => openHome('orchestration', 'subagents.models')}>
        <div className="sv-sheet" data-settings-v2-subpage={SUBAGENT_MODELS_SUBPAGE}
          data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader
            title={copy.subagentModelsTitle}
            actions={
              <Button size="sm" variant="outline" onClick={() => useSceneStore.getState().openScene('agents')}>
                {copy.openAgentsScene}
              </Button>
            }
          />
          <SettingsRowGroup>
            <SubagentModelOverrideSection />
          </SettingsRowGroup>
        </div>
      </SettingsSubPage>
    );
  }

  return (
    <div className="sv-sheet" data-settings-v2-page="orchestration" data-testid="orchestration-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.orchestration} description={copy.pageHint} />
      <ChiefGroup />
      <BudgetAndSubagents onOpenModels={openModels} />
      <div className="sv-embedded">
        <ReviewCapacitySection />
        <ToolJsonRepairSection />
      </div>
    </div>
  );
}

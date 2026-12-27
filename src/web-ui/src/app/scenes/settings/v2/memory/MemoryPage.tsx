import { useEffect } from 'react';
import { DatabaseZap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSuperAgentStore } from '@/core/super-agent';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import MemorySettingsSection from '../../pages/ai/MemorySettingsSection';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { openHome, useRoute } from '../navigation';
import { SettingsDrillRow, SettingsPageHeader, SettingsRowGroup, SettingsSubPage } from '../primitives';
import { ChiefVectorSubPage } from './ChiefVectorSubPage';

const CHIEF_VECTOR_SUBPAGE = 'chief-vector';

/**
 * Memory v2: long-term memory switches + drill row to the complete 6-field Chief vector sub-page.
 */
export default function MemoryPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);
  const route = useRoute();
  const vector = useSuperAgentStore(state => state.overview?.vectorConfig);
  const ensureSubscribed = useSuperAgentStore(state => state.ensureSubscribed);
  useEffect(() => ensureSubscribed(), [ensureSubscribed]);

  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);

  useEffect(() => {
    if (route.subPage !== CHIEF_VECTOR_SUBPAGE) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-settings-draft="true"], [role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      openHome('memory', 'memory.dimensions');
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [route.subPage]);

  if (route.subPage === CHIEF_VECTOR_SUBPAGE) {
    return (
      <SettingsSubPage parent={navLabels.memory} onBack={() => openHome('memory', 'memory.dimensions')}>
        <ChiefVectorSubPage />
      </SettingsSubPage>
    );
  }

  const summary = vector
    ? [vector.providerKind, vector.model, vector.dimensions ? `${vector.dimensions}d` : ''].filter(Boolean).join(' · ')
      || s('Configure Chief hybrid retrieval', '配置 Chief 混合语义检索', '設定 Chief 混合語意檢索')
    : s('Unavailable', '暂不可用', '暫不可用');

  return (
    <div className="sv-sheet" data-settings-v2-page="memory" data-testid="memory-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels.memory} />
      <div className="sv-embedded">
        <MemorySettingsSection />
      </div>
      <div id="settings-section-vector">
        <SettingsRowGroup title={s('Chief vector search', 'Chief 向量检索', 'Chief 向量檢索')}>
          <SettingsDrillRow
            id="memory.dimensions"
            title={s('Chief vector retrieval', 'Chief 向量检索配置', 'Chief 向量檢索設定')}
            icon={<DatabaseZap size={16} aria-hidden="true" />}
            summary={summary}
            status={vector ? (vector.enabled ? s('Enabled', '已启用', '已啟用') : s('Disabled', '已关闭', '已關閉')) : undefined}
            onClick={() => useSettingsStore.getState().openDestination(
              { pageId: 'ai.memory' },
              getInteractionMotion(),
              { subPage: CHIEF_VECTOR_SUBPAGE, rowId: 'memory.dimensions' },
            )}
          />
        </SettingsRowGroup>
      </div>
    </div>
  );
}

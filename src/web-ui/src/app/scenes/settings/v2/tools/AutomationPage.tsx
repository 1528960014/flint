import { useEffect, useState } from 'react';
import { Button } from '@openbitfun/ui';
import { CalendarClock, ShieldAlert, Zap } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSceneStore } from '@/app/stores/sceneStore';
import HooksSettingsSection from '../../pages/tools/HooksSettingsSection';
import QuickActionsSettingsSection from '../../pages/tools/QuickActionsSettingsSection';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import type { SettingsPageProps } from '../../settingsTypes';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from '../primitives';

type AutomationTab = 'jobs' | 'quick-actions' | 'hooks';

/**
 * Automation v2: replaces the 3-section vertical wall with a clean segmented view
 * (Scheduled Jobs / Quick Actions / Event Hooks) while preserving deep links.
 */
export default function AutomationPage({ sectionId }: SettingsPageProps) {
  const { t, i18n } = useTranslation('settings');
  const s = (en: string, cn: string, tw: string) => settingsCopy(i18n?.language, en, cn, tw);
  const initialTab: AutomationTab = sectionId === 'hooks'
    ? 'hooks'
    : sectionId === 'quick-actions'
      ? 'quick-actions'
      : 'jobs';
  const [tab, setTab] = useState<AutomationTab>(initialTab);

  useEffect(() => {
    if (sectionId === 'hooks') setTab('hooks');
    else if (sectionId === 'quick-actions') setTab('quick-actions');
  }, [sectionId]);

  const tabs: readonly { id: AutomationTab; label: string; icon: React.ReactNode }[] = [
    { id: 'jobs', label: s('Scheduled jobs', '定时任务总览', '排程任務總覽'), icon: <CalendarClock size={14} aria-hidden="true" /> },
    { id: 'quick-actions', label: s('Quick actions', '常用 AI 快捷动作', '常用 AI 快捷動作'), icon: <Zap size={14} aria-hidden="true" /> },
    { id: 'hooks', label: s('Event hooks', '事件 Hooks', '事件 Hooks'), icon: <ShieldAlert size={14} aria-hidden="true" /> },
  ];

  return (
    <div
      className="sv-sheet"
      data-settings-v2-subpage="automation"
      data-testid="automation-settings-v2"
      data-openbitfun-component="automation-settings-page"
      data-openbitfun-part="root"
    >
      <SettingsPageHeader
        title={t('automationExtra.pageTitle', { defaultValue: s('Automation', '自动化', '自動化') })}
        description={s(
          'Scheduled jobs, reusable AI quick actions and global event hooks',
          '定时自动任务、常用 AI 快捷动作与事件 Hooks',
          '排程自動任務、常用 AI 快捷動作與事件 Hooks',
        )}
      />

      <div
        role="tablist"
        aria-label={s('Automation sections', '自动化分区', '自動化分區')}
        style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 18 }}
      >
        {tabs.map(item => (
          <Button
            key={item.id}
            size="sm"
            variant={tab === item.id ? 'primary' : 'outline'}
            leadingIcon={item.icon}
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </Button>
        ))}
      </div>

      {tab === 'jobs' && (
        <SettingsRowGroup title={t('automationExtra.scheduledJobsTitle', { defaultValue: s('Scheduled jobs', '定时任务总览', '排程任務總覽') })}>
          <SettingsRow
            id="automation.jobs"
            title={t('automationExtra.manageJobsLabel', { defaultValue: s('Manage all scheduled jobs', '管理全部定时任务', '管理全部排程任務') })}
            description={t('automationExtra.manageJobsDesc', { defaultValue: s('Open the tasks & automation overview to inspect schedules and logs.', '跳转到任务与自动化总览面板查看执行计划与日志', '跳轉至任務與自動化總覽面板檢視執行計畫與日誌') })}
          >
            <Button
              size="sm"
              variant="outline"
              leadingIcon={<CalendarClock size={14} aria-hidden="true" />}
              onClick={() => useSceneStore.getState().openScene('todos')}
            >
              {t('automationExtra.viewAllJobsBtn', { defaultValue: s('View all jobs', '查看全部任务', '檢視全部任務') })}
            </Button>
          </SettingsRow>
        </SettingsRowGroup>
      )}

      {tab === 'quick-actions' && (
        <div className="sv-embedded" data-openbitfun-component="automation-settings-page" data-openbitfun-part="quickActions">
          <QuickActionsSettingsSection />
        </div>
      )}

      {tab === 'hooks' && (
        <div id="settings-section-hooks" className="sv-embedded" data-openbitfun-component="automation-settings-page" data-openbitfun-part="hooks">
          <HooksSettingsSection />
        </div>
      )}
    </div>
  );
}

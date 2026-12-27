import { Button } from '@openbitfun/ui';
import { CalendarClock } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useSceneStore } from '@/app/stores/sceneStore';
import { ConfigPageRow, ConfigPageSection } from '@/infrastructure/config/components/common';
import { SettingsPage } from '../shared/SettingsPage';
import HooksSettingsSection from './HooksSettingsSection';
import QuickActionsSettingsSection from './QuickActionsSettingsSection';

export default function AutomationSettingsPage() {
  const { t } = useTranslation('settings');
  return (
    <SettingsPage pageId="tools.automation" data-openbitfun-component="automation-settings-page" data-openbitfun-part="root">
      <ConfigPageSection
        title={t('automationExtra.scheduledJobsTitle', { defaultValue: '定时任务总览（Scheduled Jobs）' })}
        description={t('automationExtra.scheduledJobsDesc', { defaultValue: '汇总查看全局、项目与助理名下的所有定时自动任务' })}
      >
        <ConfigPageRow
          label={t('automationExtra.manageJobsLabel', { defaultValue: '管理全部定时任务' })}
          description={t('automationExtra.manageJobsDesc', { defaultValue: '跳转到任务与自动化总览面板查看执行计划与日志' })}
          align="center"
        >
          <Button
            size="sm"
            variant="outline"
            leadingIcon={<CalendarClock size={14} />}
            onClick={() => useSceneStore.getState().openScene('todos')}
          >
            {t('automationExtra.viewAllJobsBtn', { defaultValue: '查看全部任务' })}
          </Button>
        </ConfigPageRow>
      </ConfigPageSection>
      <div data-openbitfun-component="automation-settings-page" data-openbitfun-part="quickActions">
        <QuickActionsSettingsSection />
      </div>
      <div data-openbitfun-component="automation-settings-page" data-openbitfun-part="hooks">
        <HooksSettingsSection />
      </div>
    </SettingsPage>
  );
}

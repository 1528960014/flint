import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogHeader,
  DialogTitle,
} from '@openbitfun/ui';
import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSettingsSectionAnchor } from '../shared/useSettingsSectionAnchor';
import {
  MemoryEmbeddingSettings,
  MemoryWorkbenchPanel,
} from '@/features/memory-workbench';
import {
  ConfigPageRow,
  ConfigPageSection,
  ConfigPageSectionStack,
} from '@/infrastructure/config/components/common';

const MemorySettingsSection: React.FC<{ initialWorkbenchOpen?: boolean }> = ({
  initialWorkbenchOpen = false,
}) => {
  const { t } = useTranslation('settings/memory');
  const { t: tSettings } = useTranslation('settings');
  const [workbenchOpen, setWorkbenchOpen] = useState(initialWorkbenchOpen);

  useEffect(() => {
    if (initialWorkbenchOpen) setWorkbenchOpen(true);
  }, [initialWorkbenchOpen]);

  const sectionAnchor = useSettingsSectionAnchor('memory', true);
  const workbenchAnchor = useSettingsSectionAnchor('memory-workbench', true);

  return (
    <div
      id={sectionAnchor}
      className="openbitfun-memories-config"
      data-openbitfun-component="config"
      data-openbitfun-part="root"
    >
      <ConfigPageSectionStack>
        <ConfigPageSection title={t('sections.embedding.title')}>
          <MemoryEmbeddingSettings />
        </ConfigPageSection>

        <ConfigPageSection
          id={workbenchAnchor}
          title={t('sections.workbench.title')}
          description={t('sections.workbench.description')}
        >
          <ConfigPageRow
            label={tSettings('memoryExtra.openWorkbenchLabel', { defaultValue: '浏览、检索与管理长期记忆条目' })}
            description={tSettings('memoryExtra.openWorkbenchDesc', { defaultValue: '在独立工作台窗口中查看全局与助理记忆，支持语义搜索、编辑与遗忘' })}
            align="center"
          >
            <Button size="sm" variant="primary" onClick={() => setWorkbenchOpen(true)}>
              {tSettings('memoryExtra.openWorkbenchBtn', { defaultValue: '打开记忆工作台' })}
            </Button>
          </ConfigPageRow>
        </ConfigPageSection>
      </ConfigPageSectionStack>

      <Dialog open={workbenchOpen} onOpenChange={setWorkbenchOpen} size="xl">
        <DialogHeader>
          <DialogTitle>{t('sections.workbench.title')}</DialogTitle>
          <DialogClose />
        </DialogHeader>
        <DialogBody>
          <MemoryWorkbenchPanel />
        </DialogBody>
      </Dialog>
    </div>
  );
};

export default MemorySettingsSection;

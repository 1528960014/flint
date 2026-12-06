import React, { useCallback, useEffect, useState } from 'react';
import { Disclosure, Input, Select, Switch } from '@openbitfun/ui';
import { useTranslation } from 'react-i18next';
import {
  ConfigPageRow,
  ConfigPageSection,
} from '@/infrastructure/config/components/common';
import { useConfigSeed } from '@/infrastructure/config/hooks/useConfigSeed';
import { configManager } from '@/infrastructure/config/services/ConfigManager';
import { useNotification } from '@/shared/notification-system';
import { createLogger } from '@/shared/utils/logger';

interface WorkspaceConfigShape {
  exclude_patterns?: string[];
  encoding?: string;
  line_ending?: string;
  trim_trailing_whitespace?: boolean;
  insert_final_newline?: boolean;
}

const log = createLogger('WorkspaceGeneralSection');

const WorkspaceGeneralSection: React.FC = () => {
  const { t } = useTranslation('settings');
  const notification = useNotification();
  const seed = useConfigSeed(['workspace']);
  const seeded = seed.get<WorkspaceConfigShape | null>('workspace', null);

  const [encoding, setEncoding] = useState(seeded?.encoding || 'utf-8');
  const [lineEnding, setLineEnding] = useState(seeded?.line_ending || 'auto');
  const [trimTrailing, setTrimTrailing] = useState(Boolean(seeded?.trim_trailing_whitespace ?? false));
  const [finalNewline, setFinalNewline] = useState(Boolean(seeded?.insert_final_newline ?? true));
  const [excludeText, setExcludeText] = useState(
    Array.isArray(seeded?.exclude_patterns) ? seeded.exclude_patterns.join(', ') : 'node_modules, target, dist, .git',
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (seed.loaded) return;
    let active = true;
    void configManager
      .getOptionalConfig<WorkspaceConfigShape>('workspace')
      .then((cfg) => {
        if (!active || !cfg) return;
        if (cfg.encoding) setEncoding(cfg.encoding);
        if (cfg.line_ending) setLineEnding(cfg.line_ending);
        if (typeof cfg.trim_trailing_whitespace === 'boolean') setTrimTrailing(cfg.trim_trailing_whitespace);
        if (typeof cfg.insert_final_newline === 'boolean') setFinalNewline(cfg.insert_final_newline);
        if (Array.isArray(cfg.exclude_patterns)) setExcludeText(cfg.exclude_patterns.join(', '));
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [seed.loaded]);

  const saveField = useCallback(async (field: keyof WorkspaceConfigShape, value: unknown) => {
    setSaving(true);
    try {
      await configManager.setConfig(`workspace.${field}`, value);
      notification.success(t('workspaceGeneral.saved', { defaultValue: '已保存工作区文件规则' }));
    } catch (error) {
      log.error('Failed to save workspace field', { field, error });
      notification.error(t('workspaceGeneral.saveFailed', { defaultValue: '保存工作区设置失败' }));
    } finally {
      setSaving(false);
    }
  }, [notification, t]);

  return (
    <Disclosure summary={t('workspaceGeneral.disclosureTitle', { defaultValue: '高级：工作区文件编码、换行符与默认忽略规则' })}>
      <ConfigPageSection
        title={t('workspaceGeneral.title', { defaultValue: '文件读写与忽略规则' })}
        description={t('workspaceGeneral.description', { defaultValue: '控制工作区默认文本编码、换行符与扫描忽略目录' })}
      >
        <ConfigPageRow label={t('workspaceGeneral.encoding', { defaultValue: '默认文件编码' })} align="center">
          <Select
            size="sm"
            value={encoding}
            disabled={saving}
            options={[
              { value: 'utf-8', label: 'UTF-8' },
              { value: 'utf-16le', label: 'UTF-16 LE' },
              { value: 'gbk', label: 'GBK' },
            ]}
            onValueChange={(raw) => {
              const next = String(Array.isArray(raw) ? raw[0] : raw);
              setEncoding(next);
              void saveField('encoding', next);
            }}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('workspaceGeneral.lineEnding', { defaultValue: '默认换行符' })} align="center">
          <Select
            size="sm"
            value={lineEnding}
            disabled={saving}
            options={[
              { value: 'auto', label: t('workspaceGeneral.lineEndingAuto', { defaultValue: '自动跟随系统' }) },
              { value: 'lf', label: 'LF (\\n)' },
              { value: 'crlf', label: 'CRLF (\\r\\n)' },
            ]}
            onValueChange={(raw) => {
              const next = String(Array.isArray(raw) ? raw[0] : raw);
              setLineEnding(next);
              void saveField('line_ending', next);
            }}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('workspaceGeneral.trimTrailing', { defaultValue: '保存时去除行尾空格' })} align="center">
          <Switch
            checked={trimTrailing}
            disabled={saving}
            onChange={(e) => {
              setTrimTrailing(e.target.checked);
              void saveField('trim_trailing_whitespace', e.target.checked);
            }}
          />
        </ConfigPageRow>
        <ConfigPageRow label={t('workspaceGeneral.finalNewline', { defaultValue: '保存时确保文件末尾换行' })} align="center">
          <Switch
            checked={finalNewline}
            disabled={saving}
            onChange={(e) => {
              setFinalNewline(e.target.checked);
              void saveField('insert_final_newline', e.target.checked);
            }}
          />
        </ConfigPageRow>
        <ConfigPageRow
          label={t('workspaceGeneral.excludePatterns', { defaultValue: '默认忽略目录 / 模式' })}
          description={t('workspaceGeneral.excludePatternsDesc', { defaultValue: '英文逗号分隔，文件检索与监听会自动跳过这些路径' })}
          align="center"
        >
          <Input
            size="sm"
            value={excludeText}
            disabled={saving}
            placeholder="node_modules, target, dist, .git"
            onChange={(e) => setExcludeText(e.target.value)}
            onBlur={() => {
              const patterns = excludeText
                .split(',')
                .map((item) => item.trim())
                .filter(Boolean);
              void saveField('exclude_patterns', patterns);
            }}
          />
        </ConfigPageRow>
      </ConfigPageSection>
    </Disclosure>
  );
};

export default WorkspaceGeneralSection;

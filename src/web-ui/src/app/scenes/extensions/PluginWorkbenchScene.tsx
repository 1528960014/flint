import { useMemo } from 'react';
import { FlintPluginStorage } from '@/core/modules/pluginStorage';
import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import { useFlintModules } from '../useFlintModules';
import PluginPanel from './PluginPanel';
import './extensions.scss';

export default function PluginWorkbenchScene({ moduleId }: { moduleId: string }) {
  const { t } = useI18n('common');
  const entry = useFlintModules().find(item => item.definition.id === moduleId);
  const storage = useMemo(() => entry ? new FlintPluginStorage(moduleId) : undefined, [entry, moduleId]);
  const plugin = entry?.definition;
  if (!entry?.enabled || plugin?.kind !== 'plugin' || !storage) return null;
  return <section className="flint-extensions flint-extensions--workbench" data-openbitfun-scene="extensions" data-openbitfun-part="workbenchPanel">
    <div className="flint-extensions__body">
      <p className="flint-extensions__eyebrow">{t('modules.localOnly')}</p>
      <PluginPanel plugin={plugin} storage={storage} />
    </div>
  </section>;
}

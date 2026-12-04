import { useMemo, useState } from 'react';
import { DeclarativePanel } from '@/core/modules/DeclarativePanel';
import { FlintPluginStorage, FlintPluginStorageError } from '@/core/modules/pluginStorage';
import type { FlintDeclarativePanelSpec, FlintPanelAction } from '@/core/modules/panelSpec';
import { useI18n, type UseI18nReturn } from '@/infrastructure/i18n/hooks/useI18n';
import { CHECKLIST_MODULE_ID, type FlintPluginModule } from '../modules';

function checklist(t: UseI18nReturn['t']): FlintDeclarativePanelSpec {
  return { version: 1, title: t('modules.checklist'), summary: t('modules.checklistSummary'), blocks: [
    { type: 'status', tone: 'neutral', label: t('modules.localOnly') },
    { type: 'markdown', text: t('modules.checklistTip') },
    { type: 'toggle', id: 'reviewed', label: t('modules.checklistReviewed') },
    { type: 'toggle', id: 'verified', label: t('modules.checklistVerified') },
    { type: 'text', id: 'note', label: t('modules.checklistNote') },
    { type: 'action', id: 'save', effect: 'save-form', label: t('modules.save') },
    { type: 'action', id: 'reset', effect: 'reset-form', label: t('modules.reset') },
    { type: 'action', id: 'check', effect: 'dispatch', label: t('modules.checkProgress') },
  ] };
}

export default function PluginPanel({ plugin, storage, onStored }: {
  plugin: Readonly<FlintPluginModule>;
  storage: FlintPluginStorage;
  onStored?: () => void;
}) {
  const { t } = useI18n('common');
  const [initial] = useState(() => {
    try { return { values: storage.get('form'), failed: false }; }
    catch { return { values: undefined, failed: true }; }
  });
  const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
  const spec = useMemo(() => plugin.id === CHECKLIST_MODULE_ID ? checklist(t) : plugin.panel, [plugin, t]);

  function handleAction(action: FlintPanelAction) {
    if (action.effect === 'reset-form') {
      setFeedback({ text: t('modules.resetDone') });
      return;
    }
    if (action.effect === 'dispatch') {
      setFeedback({ text: plugin.id === CHECKLIST_MODULE_ID
        ? (action.values.reviewed && action.values.verified ? t('modules.checklistComplete') : t('modules.checklistIncomplete'))
        : t('modules.actionReceived', { id: action.id }) });
      return;
    }
    try {
      storage.set('form', action.values);
      setFeedback({ text: t('modules.saved') });
      onStored?.();
    } catch (error) {
      setFeedback({ error: true, text: error instanceof FlintPluginStorageError && error.reason === 'quota'
        ? t('modules.quotaExceeded') : t('modules.storageError') });
    }
  }

  if (!spec) return null;
  return <div className="flint-plugin-host">
    <DeclarativePanel spec={spec} saved={initial.values} onAction={handleAction} />
    {initial.failed && <p role="alert">{t('modules.storageError')}</p>}
    {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.text}</p>}
  </div>;
}

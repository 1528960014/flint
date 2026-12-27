import { useRef, useState, type ReactNode } from 'react';
import { Button, Dialog, DialogBody, DialogClose, DialogFooter, DialogHeader, DialogTitle } from '@openbitfun/ui';
import { ConfigMessage } from '@/infrastructure/config/components/common';
import { requestSettingsDraftExit, useSettingsDraft } from '@/infrastructure/config/settingsDraftRegistry';
import { useI18n } from '@/infrastructure/i18n';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';

interface Props {
  id: string;
  title: string;
  children: (saving: boolean) => ReactNode;
  dirty: boolean;
  onSave: () => Promise<void>;
  onClose: () => void;
  failure: string;
}

/** Explicit multi-field edits share the settings leave decision, including Esc and backdrop dismissal. */
export function ConnectionDialog({ id, title, children, dirty, onSave, onClose, failure }: Props) {
  const { t } = useI18n('settings');
  const scope = getActiveSurfaceScope();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const locked = useRef(false);

  async function save() {
    if (locked.current || !scope.isCurrent()) return false;
    locked.current = true;
    setSaving(true);
    setError(null);
    try {
      await onSave();
      return scope.isCurrent();
    } catch (reason) {
      if (scope.isCurrent()) setError(reason instanceof Error ? reason.message : failure);
      return false;
    } finally {
      locked.current = false;
      if (scope.isCurrent()) setSaving(false);
    }
  }

  useSettingsDraft({
    id, pageId: 'application.network', label: title, dirty, saving, save,
    // The approved navigation unmounts the editor (or calls onClose for a local dismissal).
    discard: () => undefined,
  });
  const dismiss = () => {
    if (!locked.current) requestSettingsDraftExit([id], onClose);
  };

  return <Dialog open size="sm" onOpenChange={open => { if (!open) dismiss(); }}>
    <DialogHeader><DialogTitle>{title}</DialogTitle>{!saving && <DialogClose />}</DialogHeader>
    <DialogBody>
      <div style={{ display: 'grid', gap: 12 }}>
        {children(saving)}
        {error && <ConfigMessage message={{ type: 'error', text: error }} />}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button size="sm" variant="outline" disabled={saving} onClick={dismiss}>
        {t('remoteDevices.actions.cancel')}
      </Button>
      <Button size="sm" variant="primary" disabled={saving || !dirty} loading={saving}
        onClick={async () => { if (await save()) onClose(); }}>
        {t('remoteDevices.actions.save')}
      </Button>
    </DialogFooter>
  </Dialog>;
}

import { Button, Select, Textarea } from '@openbitfun/ui';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { appearanceService, localSkinFiles, type AppearanceMode } from '@/infrastructure/appearance';
import { MAX_SKIN_BYTES, parseSkin } from '@/infrastructure/appearance/flint/flintSkin';
import { SkinValidationError, type ParsedSkin, type SkinFormat } from '@/infrastructure/appearance/flint/skinTypes';
import { useI18n } from '@/infrastructure/i18n';
import { isDesktopRuntime } from '@/infrastructure/runtime/environment';

const formats: Record<SkinFormat, string> = { flint: 'Flint', t3: 'T3 Code', vscode: 'VS Code' };

export function FlintSkinEditor({ disabled }: { disabled: boolean }) {
  const { t } = useI18n('settings/appearance');
  const [source, setSource] = useState('');
  const [filename, setFilename] = useState<string>();
  const [mode, setMode] = useState<AppearanceMode>();
  const [working, setWorking] = useState(false);
  const [operationError, setOperationError] = useState<unknown>();
  const [previewError, setPreviewError] = useState<unknown>();
  const [parsed, setParsed] = useState<ParsedSkin>();
  const [validationError, setValidationError] = useState<unknown>();
  const fileInput = useRef<HTMLInputElement>(null);
  const folder = useSyncExternalStore(localSkinFiles.subscribe, localSkinFiles.getSnapshot, localSkinFiles.getSnapshot);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        setParsed(source.trim() ? parseSkin(source, filename) : undefined);
        setValidationError(undefined);
      } catch (error) {
        setParsed(undefined);
        setValidationError(error);
      }
    }, 120);
    return () => window.clearTimeout(timer);
  }, [source, filename]);

  useEffect(() => {
    let disposed = false;
    const next = parsed
      ? appearanceService.previewSkin(parsed.skin, mode ?? parsed.skin.appearance)
      : appearanceService.cancelSkinPreview();
    void next.then(() => { if (!disposed) setPreviewError(undefined); }, error => {
      if (!disposed) setPreviewError(error);
    });
    return () => { disposed = true; };
  }, [parsed, mode]);

  useEffect(() => () => { void appearanceService.cancelSkinPreview().catch(() => undefined); }, []);

  const diagnostic = (error: unknown): string => {
    if (!(error instanceof SkinValidationError)) return t('flintSkin.errors.operation', { message: String(error) });
    switch (error.code) {
      case 'json': return t('flintSkin.errors.json');
      case 'format': return t('flintSkin.errors.format');
      case 'field': return t('flintSkin.errors.field', { path: error.path });
      case 'color': return t('flintSkin.errors.color', { path: error.path });
      case 'size': return t('flintSkin.errors.size');
      case 'cssSize': return t('flintSkin.errors.cssSize');
      case 'cssSyntax': return t('flintSkin.errors.cssSyntax');
      case 'cssUnsafe': return t('flintSkin.errors.cssUnsafe', { path: error.path });
    }
  };

  async function run(action: () => Promise<void>) {
    setOperationError(undefined);
    setWorking(true);
    try { await action(); } catch (error) { setOperationError(error); } finally { setWorking(false); }
  }

  async function save() {
    const { skin } = parseSkin(source, filename);
    const entry = await appearanceService.importSkin(skin);
    await appearanceService.select(entry.id);
    setSource('');
    setParsed(undefined);
    setFilename(undefined);
    setMode(undefined);
  }

  async function exportCurrent() {
    const skin = await appearanceService.exportSkin();
    if (!skin) throw new Error('No appearance is active');
    const data = new Blob([JSON.stringify(skin, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(data);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${skin.name.replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^-+|-+$/g, '') || 'flint-skin'}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5_000);
  }

  const error = operationError ?? validationError ?? previewError;
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => fileInput.current?.click()} disabled={working}>{t('flintSkin.import')}</Button>
        <Button size="sm" variant="outline" disabled={working || disabled} onClick={() => void run(exportCurrent)}>{t('flintSkin.export')}</Button>
        {isDesktopRuntime() && <Button size="sm" variant="outline" disabled={working} onClick={() => void run(() => localSkinFiles.reload(true))}>{t('flintSkin.reload')}</Button>}
        <input
          ref={fileInput}
          type="file"
          accept=".json,application/json"
          hidden
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void run(async () => {
              if (file.size > MAX_SKIN_BYTES) throw new SkinValidationError('size');
              setSource(await file.text());
              setFilename(file.name.replace(/\.json$/i, ''));
              setMode(undefined);
            });
          }}
        />
      </div>
      {isDesktopRuntime() && <p className="text-muted" role="status">{folder.watch === 'unavailable'
        ? t('flintSkin.folderUnavailable') : t('flintSkin.folderHint')}</p>}
      {folder.issues.map(issue => <p key={issue.file} className="text-danger" role="alert">{issue.file}: {diagnostic(issue.error)}</p>)}
      <Textarea
        aria-label={t('flintSkin.json')}
        placeholder={t('flintSkin.json')}
        spellCheck={false}
        rows={8}
        className="font-mono"
        value={source}
        disabled={working}
        onChange={event => { setSource(event.target.value); setOperationError(undefined); }}
      />
      {error != null && <p className="text-danger" role="alert">{diagnostic(error)}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" disabled={!parsed || validationError != null || previewError != null || working || disabled} onClick={() => void run(save)}>{t('flintSkin.apply')}</Button>
        {source && <Button size="sm" variant="text" disabled={working} onClick={() => {
          setSource(''); setParsed(undefined); setMode(undefined); setOperationError(undefined);
        }}>{t('flintSkin.cancel')}</Button>}
        {parsed && <>
          <Select size="sm" aria-label={t('flintSkin.previewMode')} value={mode ?? parsed.skin.appearance} onValueChange={value => setMode(value === 'light' ? 'light' : 'dark')} options={[
            { value: 'light', label: t('flintSkin.light') }, { value: 'dark', label: t('flintSkin.dark') },
          ]} />
          <span className="rounded-md border border-subtle bg-surface px-2 py-1 text-muted" role="status">{t('flintSkin.preview', { format: formats[parsed.format] })}</span>
        </>}
      </div>
    </div>
  );
}

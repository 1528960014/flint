import { useEffect, useState } from 'react';
import { Button, Input, Select, StatusPill, Switch, type ComboboxOption } from '@openbitfun/ui';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { BrowserEngineKind } from '@/infrastructure/api/service-api/FingerprintBrowserAPI';
import { parseStrictInteger, useBlurCommitDraft } from '../../hooks/useBlurCommitDraft';
import { settingsCopy } from '../../pages/shared/settingsCopy';
import { SettingsPageHeader, SettingsRow, SettingsRowGroup } from '../primitives';
import { browserControlCopy } from './copy';
import { formatKernelBytes, type FingerprintBrowserController } from './useFingerprintBrowser';

const BRAND_OPTIONS: ComboboxOption[] = [
  { value: 'Chrome', label: 'Chrome' },
  { value: 'Edge', label: 'Edge' },
  { value: 'Opera', label: 'Opera' },
  { value: 'Vivaldi', label: 'Vivaldi' },
];

const PLATFORM_OPTIONS: ComboboxOption[] = [
  { value: 'windows', label: 'Windows' },
  { value: 'macos', label: 'macOS' },
  { value: 'linux', label: 'Linux' },
];

interface Props {
  fp: FingerprintBrowserController;
}

/** Sub-page: Fingerprint browser engine/kernel, multi-profile list, and local import — zero Disclosure bars. */
export function FingerprintSubPage({ fp }: Props) {
  const { i18n } = useTranslation('settings');
  const copy = browserControlCopy(i18n?.language);
  const { status, busy, loading, error, info, progress, isInstalling, percent, configuredEngine, fallbackActive } = fp;

  const [localPath, setLocalPath] = useState(status?.customExecutablePath ?? '');
  const [localPathDirty, setLocalPathDirty] = useState(false);

  useEffect(() => {
    if (!localPathDirty && status?.customExecutablePath !== undefined) {
      setLocalPath(status.customExecutablePath ?? '');
    }
  }, [localPathDirty, status?.customExecutablePath]);
  const [newName, setNewName] = useState('');
  const [newSeed, setNewSeed] = useState('');
  const [newBrand, setNewBrand] = useState('Chrome');
  const [newPlatform, setNewPlatform] = useState('windows');
  const [newTimezone, setNewTimezone] = useState('');
  const [newProxy, setNewProxy] = useState('');

  const mirrorDraft = useBlurCommitDraft({
    value: status?.downloadMirrorPrefix ?? '',
    onCommit: async text => {
      await fp.updateSettings({ downloadMirrorPrefix: text.trim() || null });
    },
  });

  const timeoutDraft = useBlurCommitDraft({
    value: status?.idleTimeoutSecs != null ? String(status.idleTimeoutSecs) : '0',
    validate: text => (!text.trim() || parseStrictInteger(text, 0, 86400) === null ? '0–86400' : null),
    onCommit: async text => {
      const secs = parseStrictInteger(text, 0, 86400);
      if (secs === null) throw new Error('0–86400');
      await fp.updateSettings({ idleTimeoutSecs: secs });
    },
  });

  const profiles = status?.profiles ?? [];
  const runningByProfile = new Map((status?.runningInstances ?? []).map(i => [i.profileId, i]));
  const profileOptions: ComboboxOption[] = profiles.map(p => ({ value: p.id, label: `${p.name} (seed ${p.seed})` }));

  const kernelTone: 'success' | 'warning' | 'neutral' = isInstalling
    ? 'warning'
    : status?.installed && status.enabled
      ? 'success'
      : 'neutral';
  const kernelLabel = isInstalling
    ? copy.fpDownloading(percent)
    : status?.installed
      ? `${copy.fpInstalled}${status.kernelVersion ? ` · ${status.kernelVersion}` : ''}`
      : copy.fpNotInstalled;

  const handleCreateProfile = async () => {
    const trimmed = newName.trim();
    if (!trimmed) return;
    const parsedSeed = newSeed.trim() ? Number.parseInt(newSeed.trim(), 10) : undefined;
    const ok = await fp.createProfile({
      name: trimmed,
      seed: parsedSeed && Number.isFinite(parsedSeed) && parsedSeed > 0 ? parsedSeed : undefined,
      brand: newBrand,
      platform: newPlatform,
      timezone: newTimezone.trim() || undefined,
      proxyServer: newProxy.trim() || undefined,
    });
    if (ok) {
      setNewName('');
      setNewSeed('');
      setNewTimezone('');
      setNewProxy('');
    }
  };

  return (
    <div className="sv-sheet" data-settings-v2-subpage="fingerprint" data-testid="browser-fingerprint-subpage"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader
        title={copy.fpTitle}
        actions={
          <Button size="sm" variant="outline" leadingIcon={<RefreshCw size={13} />}
            loading={loading} disabled={busy} onClick={() => void fp.refresh()}>
            {copy.refresh}
          </Button>
        }
      />

      {/* Card A: Engine & kernel status */}
      <SettingsRowGroup title={copy.fpCardEngine}>
        {error && <div className="sv-bc-notice sv-bc-notice--err" role="alert">{error}</div>}
        {fallbackActive && <div className="sv-bc-notice sv-bc-notice--warn" role="status">{copy.fpFallbackNote}</div>}

        <SettingsRow id="browser.fpEngine" title={copy.fpEngineLabel} width="choice">
          <Select size="sm" aria-label={copy.fpEngineLabel} value={configuredEngine} disabled={busy}
            options={[
              { value: 'camoufox', label: copy.fpEngineCamoufox },
              { value: 'chromium', label: copy.fpEngineChromium },
            ]}
            onValueChange={val => void fp.switchEngine(String(val) as BrowserEngineKind)} />
        </SettingsRow>

        <SettingsRow id="browser.fpKernel" title={copy.fpKernelStatus}
          description={status?.installed ? (status.executablePath || status.runtimeDir) : undefined}>
          <div className="sv-bc-actions">
            <StatusPill tone={kernelTone}>{kernelLabel}</StatusPill>
            <div className="sv-bc-actions__btns">
              <Button size="sm" variant={status?.installed && !fallbackActive ? 'outline' : 'primary'}
                disabled={busy || loading || isInstalling}
                onClick={() => void fp.install(status?.downloadMirrorPrefix ?? undefined)}>
                {status?.installed && !fallbackActive ? copy.fpReinstall : copy.fpInstall}
              </Button>
              {status?.installed && (
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void fp.uninstall()}>
                  {copy.fpUninstall}
                </Button>
              )}
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void fp.openRuntimeDir()}>
                {copy.openDir}
              </Button>
            </div>
          </div>
        </SettingsRow>

        {isInstalling && (
          <div className="sv-bc-progress" role="status" aria-live="polite">
            <div className="sv-bc-progress__track">
              <div className="sv-bc-progress__fill" style={{ transform: `scaleX(${percent / 100})` }} />
            </div>
            <div className="sv-bc-progress__meta">
              <span>{progress?.message || copy.fpDownloading(percent)}</span>
              <span>
                {progress?.downloadedBytes ? formatKernelBytes(progress.downloadedBytes) : '0 B'}
                {progress?.totalBytes ? ` / ${formatKernelBytes(progress.totalBytes)}` : ''} ({percent}%)
              </span>
            </div>
          </div>
        )}

        {status?.installed && (
          <>
            <SettingsRow id="browser.fpEnable" title={copy.fpEnable} width="switch">
              <Switch aria-label={copy.fpEnable} checked={status.enabled} disabled={busy}
                onChange={e => void fp.updateSettings({ enabled: e.target.checked })} />
            </SettingsRow>
            <SettingsRow id="browser.fpSlipwing" title={copy.fpSlipwing} width="switch">
              <Switch aria-label={copy.fpSlipwing} checked={status.useWithSlipwing}
                disabled={busy || !status.enabled}
                onChange={e => void fp.updateSettings({ useWithSlipwing: e.target.checked })} />
            </SettingsRow>
            <SettingsRow id="browser.fpDefault" title={copy.fpDefaultProfile} width="choice">
              <Select size="sm" aria-label={copy.fpDefaultProfile} value={status.defaultProfileId}
                options={profileOptions} disabled={busy || profileOptions.length === 0}
                onValueChange={val => void fp.setDefaultProfile(String(val))} />
            </SettingsRow>
          </>
        )}
      </SettingsRowGroup>

      {/* Card B: Multi-profile management */}
      <SettingsRowGroup title={copy.fpCardProfiles} count={profiles.length}>
        {info && <div className="sv-bc-notice" role="status">{info}</div>}
        {profiles.length === 0 ? (
          <div className="sv-bc-empty">{copy.fpNoProfiles}</div>
        ) : profiles.map(profile => {
          const running = runningByProfile.get(profile.id);
          const runningEndpoint = running?.cdpUrl || running?.bidiUrl || null;
          const isDefault = status?.defaultProfileId === profile.id;
          const summary = [`seed ${profile.seed}`, profile.brand, profile.platform, profile.timezone, profile.proxyServer ? 'proxy' : '']
            .filter(Boolean).join(' · ');
          return (
            <div key={profile.id} className="sv-bc-profile" data-testid="fingerprint-profile-row">
              <div className="sv-bc-profile__meta">
                <div className="sv-bc-profile__title">
                  <span>{profile.name}</span>
                  {isDefault && <StatusPill tone="accent">{copy.fpDefaultBadge}</StatusPill>}
                  {running && (
                    <StatusPill tone="success">
                      {running.cdpPort ? `CDP :${running.cdpPort}` : (running.bidiUrl ? 'BiDi' : settingsCopy(i18n?.language, 'Running', '运行中', '執行中'))}
                    </StatusPill>
                  )}
                </div>
                <div className="sv-bc-profile__desc">{runningEndpoint ? `${summary} · ${runningEndpoint}` : summary}</div>
              </div>
              <div className="sv-bc-profile__actions">
                {runningEndpoint && (
                  <Button size="sm" variant="outline" onClick={() => void navigator.clipboard?.writeText(runningEndpoint)}>
                    {copy.fpCopyCdp}
                  </Button>
                )}
                <Button size="sm" variant="outline" disabled={busy || !status?.installed}
                  onClick={() => void fp.launchProfile(profile.id, 'login')}>
                  {copy.fpOpenLogin}
                </Button>
                {running ? (
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void fp.stopProfile(profile.id)}>
                    {copy.fpStop}
                  </Button>
                ) : (
                  <Button size="sm" variant="outline" disabled={busy || !status?.installed}
                    onClick={() => void fp.launchProfile(profile.id, 'cdp')}>
                    {copy.fpStartCdp}
                  </Button>
                )}
                {profile.id !== 'agent-default' && (
                  <Button size="sm" variant="quiet" tone="danger" disabled={busy}
                    onClick={() => void fp.deleteProfile(profile.id, profile.name)}>
                    {copy.fpDelete}
                  </Button>
                )}
              </div>
            </div>
          );
        })}

        <div className="sv-bc-new-profile">
          <Input size="sm" aria-label={copy.fpNewName} placeholder={copy.fpNewName} value={newName} onChange={e => setNewName(e.target.value)} />
          <Input size="sm" type="number" aria-label={copy.fpSeed} placeholder={copy.fpSeed} value={newSeed} onChange={e => setNewSeed(e.target.value)} />
          <Select size="sm" aria-label="Brand" value={newBrand} options={BRAND_OPTIONS} onValueChange={v => setNewBrand(String(v))} />
          <Select size="sm" aria-label="Platform" value={newPlatform} options={PLATFORM_OPTIONS} onValueChange={v => setNewPlatform(String(v))} />
          <Input size="sm" aria-label={copy.fpTimezone} placeholder={copy.fpTimezone} value={newTimezone} onChange={e => setNewTimezone(e.target.value)} />
          <Input size="sm" aria-label={copy.fpProxy} placeholder={copy.fpProxy} value={newProxy} onChange={e => setNewProxy(e.target.value)} />
          <Button size="sm" variant="primary" disabled={busy || !newName.trim()} onClick={() => void handleCreateProfile()}>
            {copy.fpCreate}
          </Button>
        </div>
      </SettingsRowGroup>

      {/* Card C: Local import & download acceleration */}
      <SettingsRowGroup title={copy.fpCardAdvanced}>
        <SettingsRow id="browser.fpLocalImport" title={copy.fpLocalPath} width="input">
          <div className="sv-bc-path-input">
            <Input size="sm" aria-label={copy.fpLocalPath} value={localPath}
              placeholder="/path/to/camoufox" onChange={e => { setLocalPathDirty(true); setLocalPath(e.target.value); }} />
            <Button size="sm" variant="outline" disabled={busy || !localPath.trim()}
              onClick={() => void fp.importLocal(localPath).then(ok => { if (ok) setLocalPathDirty(false); })}>
              {copy.fpImport}
            </Button>
          </div>
        </SettingsRow>
        <SettingsRow id="browser.fpMirror" title={copy.fpMirror} description={copy.fpMirrorDesc} width="input"
          feedback={{ saved: mirrorDraft.saved, pending: mirrorDraft.pending, error: mirrorDraft.error, retry: mirrorDraft.retry }}>
          <Input {...mirrorDraft.inputProps} size="sm" aria-label={copy.fpMirror}
            placeholder="https://gh-proxy.com/" disabled={mirrorDraft.pending} />
        </SettingsRow>
        <SettingsRow id="browser.fpIdleTimeout" title={copy.fpIdleTimeout} description={copy.fpIdleTimeoutDesc} width="input"
          feedback={{ saved: timeoutDraft.saved, pending: timeoutDraft.pending, error: timeoutDraft.error, retry: timeoutDraft.retry }}>
          <Input {...timeoutDraft.inputProps} size="sm" inputMode="numeric" aria-label={copy.fpIdleTimeout}
            placeholder="0" disabled={timeoutDraft.pending} />
        </SettingsRow>
      </SettingsRowGroup>
    </div>
  );
}

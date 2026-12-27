import { useEffect } from 'react';
import { Button, IconButton, Select, StatusPill, Switch } from '@openbitfun/ui';
import { Globe, KeyRound, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { browserLinkPreferenceStore } from '@/infrastructure/config/services/browserLinkPreference';
import { getInteractionMotion } from '@/shared/utils/motionPreference';
import { labels } from '../../catalog/labels';
import ExternalControlSection from '../../pages/tools/ExternalControlSection';
import { useSettingsStore } from '../../settingsStore';
import type { SettingsPageProps } from '../../settingsTypes';
import { openHome, useRoute } from '../navigation';
import {
  SettingsDrillRow,
  SettingsPageHeader,
  SettingsRow,
  SettingsRowGroup,
  SettingsSubPage,
} from '../primitives';
import { browserControlCopy } from './copy';
import { FingerprintSubPage } from './FingerprintSubPage';
import { CHROME_DEBUG_URL, EDGE_DEBUG_URL, useBrowserControl } from './useBrowserControl';
import { useFingerprintBrowser } from './useFingerprintBrowser';
import './browserControl.scss';

const SUBPAGE_TRIGGERS: Readonly<Record<string, string>> = {
  fingerprint: 'browser.fingerprint',
  'external-control': 'browser.externalControl',
};

/**
 * Browser & Desktop Control v2: 3 uniform `.sv-card` groups (Web & browser connection /
 * Desktop control / Advanced engines & external control) + 2 drill-in sub-pages.
 */
export default function BrowserControlPage(_props: SettingsPageProps) {
  const { i18n } = useTranslation('settings');
  const navLabels = labels(i18n?.language);
  const copy = browserControlCopy(i18n?.language);
  const route = useRoute();
  const linkTarget = useStore(browserLinkPreferenceStore, s => s.target);
  const setLinkTarget = useStore(browserLinkPreferenceStore, s => s.setTarget);
  const bc = useBrowserControl();
  const fp = useFingerprintBrowser(() => void bc.refresh());

  const activeSubPage = route.subPage && route.subPage in SUBPAGE_TRIGGERS ? route.subPage : undefined;

  useEffect(() => {
    if (!activeSubPage) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[data-settings-draft="true"], [role="dialog"]')) return;
      event.preventDefault();
      event.stopPropagation();
      openHome('browser-control', SUBPAGE_TRIGGERS[activeSubPage]);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeSubPage]);

  const openSubPage = (subPage: keyof typeof SUBPAGE_TRIGGERS) => {
    useSettingsStore.getState().openDestination(
      { pageId: 'tools.desktop-control' },
      getInteractionMotion(),
      { subPage, rowId: SUBPAGE_TRIGGERS[subPage] },
    );
  };

  if (activeSubPage === 'fingerprint') {
    return (
      <SettingsSubPage parent={navLabels['browser-control']} onBack={() => openHome('browser-control', 'browser.fingerprint')}>
        <FingerprintSubPage fp={fp} />
      </SettingsSubPage>
    );
  }

  if (activeSubPage === 'external-control') {
    return (
      <SettingsSubPage parent={navLabels['browser-control']} onBack={() => openHome('browser-control', 'browser.externalControl')}>
        <div className="sv-sheet" data-settings-v2-subpage="external-control" data-testid="browser-external-control-subpage"
          data-openbitfun-scene="settings" data-openbitfun-part="content">
          <SettingsPageHeader title={copy.extTitle} />
          <div className="sv-embedded">
            <ExternalControlSection />
          </div>
        </div>
      </SettingsSubPage>
    );
  }

  const slipwing = bc.slipwing;
  const edgeTarget = slipwing?.defaultBrowser === 'edge';
  const conn = slipwing?.browserConnection ?? null;
  const connected = Boolean(conn?.connected);

  const blockerText = !bc.isDesktop || bc.peerModeActive || bc.peerUnsupported
    ? null
    : !bc.computerUseEnabled
      ? copy.blockerOff
      : slipwing && !slipwing.bundled
        ? copy.blockerMissingBundle
        : slipwing && !slipwing.nodeSupported
          ? copy.blockerNode(slipwing.nodeVersion)
          : null;

  const connTone: 'success' | 'warning' | 'neutral' = bc.connectPending
    ? 'warning'
    : connected
      ? 'success'
      : conn?.status === 'stale'
        ? 'warning'
        : 'neutral';
  const connLabel = bc.connectPending
    ? copy.statusConnecting
    : connected
      ? conn?.tabs != null ? copy.statusConnectedTabs(conn.tabs) : copy.statusConnected
      : conn?.status === 'stale'
        ? copy.statusStale
        : copy.statusDisconnected;

  const engineTone: 'success' | 'warning' | 'neutral' = !slipwing
    ? 'neutral'
    : !slipwing.bundled || !slipwing.nodeSupported || slipwing.status === 'error'
      ? 'warning'
      : slipwing.running
        ? 'success'
        : 'neutral';
  const engineLabel = !slipwing
    ? '—'
    : !slipwing.bundled
      ? copy.engineMissing
      : !slipwing.nodeSupported
        ? copy.engineNodeOld
        : slipwing.running
          ? copy.engineRunning
          : slipwing.status === 'starting'
            ? copy.engineStarting
            : slipwing.status === 'error'
              ? copy.engineError
              : copy.engineStopped;

  const controlsDisabled = Boolean(blockerText) || bc.busy || bc.statusLoading;
  const showDebugUrlBtn = !connected && !bc.connectPending && (edgeTarget
    ? Boolean(conn?.edgeInstalled) && !conn?.edgeRemoteDebuggingReady
    : Boolean(conn?.chromeInstalled) && !conn?.remoteDebuggingReady);

  const fpEngineName = fp.effectiveEngine === 'chromium' ? 'Chromium' : 'Camoufox';
  const fpStatusLabel = fp.isInstalling
    ? copy.fpDownloading(fp.percent)
    : fp.status?.installed
      ? copy.fpInstalled
      : copy.fpNotInstalled;

  const handleCopyDebugUrl = async () => {
    const url = edgeTarget ? EDGE_DEBUG_URL : CHROME_DEBUG_URL;
    try { await navigator.clipboard.writeText(url); bc.setInlineInfo(copy.copiedDebugUrl(url)); }
    catch { bc.setInlineInfo(url); }
  };

  return (
    <div className="sv-sheet" data-settings-v2-page="browser-control" data-testid="browser-control-settings-v2"
      data-openbitfun-scene="settings" data-openbitfun-part="content">
      <SettingsPageHeader title={navLabels['browser-control']} />

      {/* Card 1: Web & browser connection */}
      <SettingsRowGroup
        title={copy.cardWeb}
        actions={bc.isDesktop && !bc.peerUnsupported ? (
          <IconButton size="sm" variant="quiet" aria-label={copy.refresh}
            loading={bc.statusLoading} disabled={bc.busy}
            icon={<RefreshCw size={14} aria-hidden="true" />}
            onClick={() => void bc.refresh()} />
        ) : undefined}
      >
        {blockerText && <div className="sv-bc-notice sv-bc-notice--warn" role="status">{blockerText}</div>}
        {bc.inlineError && <div className="sv-bc-notice sv-bc-notice--err" role="alert">{bc.inlineError}</div>}
        {bc.inlineInfo && <div className="sv-bc-notice" role="status">{bc.inlineInfo}</div>}

        <SettingsRow id="browser.useBuiltin" title={copy.useBuiltin} description={copy.useBuiltinDesc} width="switch">
          <Switch aria-label={copy.useBuiltin} checked={linkTarget === 'builtin'}
            onChange={e => setLinkTarget(e.target.checked ? 'builtin' : 'external')} />
        </SettingsRow>

        {bc.isDesktop && !bc.peerModeActive && !bc.peerUnsupported && slipwing?.supported && (
          <>
            <SettingsRow id="browser.defaultBrowser" title={copy.defaultBrowser}
              description={copy.defaultBrowserDesc} width="choice">
              <Select size="sm" aria-label={copy.defaultBrowser}
                value={slipwing.defaultBrowser || 'clean'} disabled={controlsDisabled}
                options={[
                  { value: 'clean', label: copy.browserClean },
                  { value: 'chrome', label: copy.browserChrome },
                  { value: 'edge', label: copy.browserEdge },
                  { value: 'space', label: copy.browserSpace },
                ]}
                onValueChange={val => void bc.setDefaultBrowser(String(val)).catch(() => undefined)} />
            </SettingsRow>

            <SettingsRow id="browser.connect"
              title={edgeTarget ? copy.connectEdge : copy.connectChrome}
              description={copy.connectDesc(edgeTarget ? 'Edge' : 'Chrome')}
              width="switch">
              <Switch aria-label={edgeTarget ? copy.connectEdge : copy.connectChrome}
                checked={connected || bc.connectPending} disabled={controlsDisabled}
                onChange={e => void (e.target.checked ? bc.connectBrowser() : bc.disconnectBrowser())} />
            </SettingsRow>

            <SettingsRow id="browser.connStatus" title={copy.connectionStatus}>
              <div className="sv-bc-inline">
                <StatusPill tone={connTone} role="status">{connLabel}</StatusPill>
                {conn?.status === 'stale' && !bc.connectPending && (
                  <Button size="sm" variant="outline" disabled={controlsDisabled}
                    onClick={() => void bc.connectBrowser()}>
                    {copy.reconnect}
                  </Button>
                )}
                {showDebugUrlBtn && (
                  <Button size="sm" variant="outline" disabled={bc.busy} onClick={() => void handleCopyDebugUrl()}>
                    {copy.copyDebugUrl}
                  </Button>
                )}
              </div>
            </SettingsRow>
          </>
        )}
      </SettingsRowGroup>

      {/* Card 2: Desktop control (Computer Use) */}
      <SettingsRowGroup
        title={copy.cardDesktop}
        note={bc.platform === 'windows' && bc.computerUseEnabled && slipwing?.supported
          ? 'Windows · Slipwing runtime active'
          : undefined}
      >
        {!bc.isDesktop ? (
          <SettingsRow id="tools.desktop" title={copy.enableDesktop} description={copy.desktopOnly} width="block">
            <span />
          </SettingsRow>
        ) : bc.peerUnsupported ? (
          <SettingsRow id="tools.desktop" title={copy.enableDesktop} description={copy.peerUnsupported} width="block">
            <span />
          </SettingsRow>
        ) : (
          <>
            <SettingsRow id="tools.desktop" title={copy.enableDesktop} description={copy.enableDesktopDesc} width="switch">
              <Switch aria-label={copy.enableDesktop} checked={bc.computerUseEnabled}
                disabled={bc.busy || bc.statusLoading}
                onChange={e => void bc.setDesktopEnabled(e.target.checked).catch(() => undefined)} />
            </SettingsRow>

            {bc.computerUseEnabled && slipwing?.supported && (
              <>
                <SettingsRow id="browser.mode" title={copy.defaultMode} description={copy.defaultModeDesc}
                  width="choice">
                  <Select size="sm" aria-label={copy.defaultMode}
                    value={slipwing.defaultMode || 'background'} disabled={bc.busy || bc.statusLoading}
                    options={[
                      { value: 'background', label: copy.modeBackground },
                      { value: 'watch', label: copy.modeWatch },
                      { value: 'record', label: copy.modeRecord },
                      { value: 'direct', label: copy.modeDirect },
                    ]}
                    onValueChange={val => void bc.setDefaultMode(String(val)).catch(() => undefined)} />
                </SettingsRow>

                <SettingsRow id="browser.shareWithAcp" title={copy.shareWithAcp}
                  description={copy.shareWithAcpDesc} width="switch">
                  <Switch aria-label={copy.shareWithAcp} checked={slipwing.shareWithAcp}
                    disabled={bc.busy || bc.statusLoading}
                    onChange={e => void bc.setShareWithAcp(e.target.checked).catch(() => undefined)} />
                </SettingsRow>

                <SettingsRow id="browser.engineStatus" title={copy.engineStatus}>
                  <div className="sv-bc-inline">
                    <StatusPill tone={engineTone} role="status">{engineLabel}</StatusPill>
                    <Button size="sm" variant="outline"
                      disabled={bc.busy || !slipwing.bundled || !slipwing.nodeSupported}
                      onClick={() => void bc.syncRuntime(slipwing.running)}>
                      {slipwing.running ? copy.restartEngine : copy.startEngine}
                    </Button>
                    <Button size="sm" variant="outline" disabled={bc.busy}
                      onClick={() => void bc.openSlipwingDataDir()}>
                      {copy.openDir}
                    </Button>
                  </div>
                </SettingsRow>
              </>
            )}
          </>
        )}
      </SettingsRowGroup>

      {/* Card 3: Advanced engines & external control */}
      {bc.isDesktop && !bc.peerModeActive && (
        <SettingsRowGroup title={copy.cardAdvanced}>
          <SettingsDrillRow
            id="browser.fingerprint"
            title={copy.fpTitle}
            icon={<Globe size={16} aria-hidden="true" />}
            summary={copy.fpSummary(fpEngineName, fp.status?.profiles?.length ?? 0)}
            status={fpStatusLabel}
            onClick={() => openSubPage('fingerprint')}
          />
          <SettingsDrillRow
            id="browser.externalControl"
            title={copy.extTitle}
            icon={<KeyRound size={16} aria-hidden="true" />}
            summary={copy.extSummary}
            onClick={() => openSubPage('external-control')}
          />
        </SettingsRowGroup>
      )}
    </div>
  );
}

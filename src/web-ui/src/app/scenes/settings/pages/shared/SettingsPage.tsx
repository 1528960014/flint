import { isSessionSceneId } from '@/app/components/SceneBar/types';
import { isGlobalOverlaySceneId } from '@/app/scenes/registry';
import { useSceneStore } from '@/app/stores/sceneStore';
import {
  ConfigPageContent,
  ConfigPageHeader,
  ConfigPageLayout,
} from '@/infrastructure/config/components/common';
import { Button } from '@openbitfun/ui';
import { Sparkles } from 'lucide-react';
import React, { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { getSettingsPageManifest } from '../../settingsRegistry';
import type { SettingsPageId } from '../../settingsTypes';

interface SettingsPageProps extends React.HTMLAttributes<HTMLDivElement> {
  pageId: SettingsPageId;
  /** Hide the page subtitle for self-explanatory pages to keep the header light. */
  hideSubtitle?: boolean;
  /** Optional custom controls rendered on the right edge of the page header. */
  headerExtra?: React.ReactNode;
  /**
   * When provided, renders a compact "Ask AI to configure" button in the header.
   * Clicking returns to the session workbench and prefills the chat composer.
   */
  askAiPrompt?: string;
  askAiLabel?: string;
  /** When embedded inside a v2 .sv-sheet host, skip the duplicate outer layout and header. */
  embedded?: boolean;
  children: React.ReactNode;
}

export function openChatWithSettingsPrompt(prompt: string): void {
  const scenes = useSceneStore.getState();
  if (isGlobalOverlaySceneId(scenes.activeTabId)) {
    scenes.returnToWorkbench();
  }
  const latest = useSceneStore.getState();
  if (!isSessionSceneId(latest.activeTabId)) {
    latest.openScene('session');
  }
  if (typeof window !== 'undefined') {
    window.requestAnimationFrame(() => {
      window.setTimeout(() => {
        window.dispatchEvent(new CustomEvent('fill-chat-input', {
          detail: { message: prompt },
        }));
      }, 60);
    });
  }
}

/** One header and scroll owner per settings destination; children are inline sections. */
export function SettingsPage({
  pageId,
  hideSubtitle = false,
  headerExtra,
  askAiPrompt,
  askAiLabel,
  embedded = false,
  children,
  ...props
}: SettingsPageProps) {
  const { t, i18n } = useTranslation('settings');
  const page = getSettingsPageManifest(pageId);
  const subtitle = !hideSubtitle && page.descriptionKey
    ? t(page.descriptionKey, { defaultValue: '' })
    : '';
  const handleAskAi = useCallback(() => {
    if (askAiPrompt) {
      openChatWithSettingsPrompt(askAiPrompt);
    }
  }, [askAiPrompt]);

  const lang = (i18n?.language ?? '').toLowerCase();
  const isZhTw = lang.startsWith('zh-tw') || lang.startsWith('zh-hk') || lang.startsWith('zh-mo') || lang.startsWith('zh-hant');
  const defaultAskAiLabel = isZhTw ? '讓 AI 幫我設定' : lang.startsWith('zh') ? '让 AI 帮我配' : 'Configure with AI';
  const resolvedExtra = askAiPrompt || headerExtra ? (
    <div style={{ display: 'inline-flex', alignItems: 'center', gap: 'var(--openbitfun-space-2)' }}>
      {headerExtra}
      {askAiPrompt ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={handleAskAi}
        >
          <Sparkles size={14} aria-hidden="true" />
          <span>{askAiLabel || defaultAskAiLabel}</span>
        </Button>
      ) : null}
    </div>
  ) : undefined;

  if (embedded) {
    return (
      <div className="sv-embedded-page" {...props}>
        {children}
      </div>
    );
  }

  return (
    <ConfigPageLayout {...props}>
      <ConfigPageHeader
        title={t(page.labelKey)}
        subtitle={subtitle || undefined}
        extra={resolvedExtra}
      />
      <ConfigPageContent>{children}</ConfigPageContent>
    </ConfigPageLayout>
  );
}

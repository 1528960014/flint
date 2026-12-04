import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  InlineSparkCard,
  type SparkBridgeRequest,
  type SparkCardStatus,
  type SparkPermission,
  type SparkTemplateContent,
} from '@/features/sparks-kit';
import { sparkRuntimeApi } from '@/features/sparks-runtime/sparkRuntimeApi';
import { miniAppAPI, type MiniApp } from '@/infrastructure/api/service-api/MiniAppAPI';
import { useAppearance } from '@/infrastructure/appearance';
import { isTauriRuntime } from '@/infrastructure/runtime';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useMiniAppNavigation } from '@/app/scenes/sparks/miniAppNavigationStore';

export interface ChatInlineSparkPreviewProps {
  sparkId: string;
  title?: string;
  inlineHtml?: string;
  inlineCss?: string;
  inlineJs?: string;
  inlineJsx?: string;
  isStreaming?: boolean;
  onResize?: () => void;
}

function escapeInlineScript(value: string): string {
  return value.replace(/<\/script/gi, '<\\/script');
}

function combineSparkHtml(html?: string, css?: string, js?: string): string | undefined {
  const trimmedCss = css?.trim();
  const trimmedHtml = html?.trim();
  const trimmedJs = js?.trim();
  if (!trimmedCss && !trimmedHtml && !trimmedJs) return undefined;

  const styleBlock = trimmedCss ? `<style>${trimmedCss}</style>` : '';
  const scriptBlock = trimmedJs ? `<script>${escapeInlineScript(trimmedJs)}</script>` : '';

  if (trimmedHtml && /^\s*(?:<!doctype|<html[\s>])/i.test(trimmedHtml)) {
    let doc = trimmedHtml;
    if (styleBlock) {
      doc = /<\/head>/i.test(doc) ? doc.replace(/<\/head>/i, `${styleBlock}</head>`) : `${styleBlock}\n${doc}`;
    }
    if (scriptBlock) {
      doc = /<\/body>/i.test(doc) ? doc.replace(/<\/body>/i, `${scriptBlock}</body>`) : `${doc}\n${scriptBlock}`;
    }
    return doc;
  }

  return [styleBlock, trimmedHtml ?? '<div id="app"></div>', scriptBlock].filter(Boolean).join('\n');
}

function extractSparkPermissions(app: MiniApp | null): SparkPermission[] {
  if (!app?.permissions) return [];
  const list: SparkPermission[] = [];
  if (app.permissions.fs?.read?.length || app.permissions.fs?.write?.length) list.push('fs');
  if (app.permissions.shell?.allow?.length) list.push('shell');
  if (app.permissions.net?.allow?.length) list.push('net');
  return list;
}

export const ChatInlineSparkPreview: React.FC<ChatInlineSparkPreviewProps> = ({
  sparkId,
  title,
  inlineHtml,
  inlineCss,
  inlineJs,
  inlineJsx,
  isStreaming = false,
  onResize,
}) => {
  const { current } = useAppearance();
  // Miniapp navigation owns pinned Spark ids: its sidebar shortcuts resolve
  // title and icon from the catalog. The generic sidebar pin list has no
  // contribution for `miniapp:<id>` and would render an unavailable entry.
  const { pinnedAppIds, setPinned } = useMiniAppNavigation();
  const [loadedApp, setLoadedApp] = useState<MiniApp | null>(null);
  const [loadError, setLoadError] = useState(false);

  const hasInlineContent = Boolean(inlineHtml?.trim() || inlineJs?.trim() || inlineJsx?.trim());

  useEffect(() => {
    if (!sparkId || hasInlineContent || !isTauriRuntime()) return;
    let cancelled = false;
    const mode = current?.mode === 'light' ? 'light' : 'dark';
    void miniAppAPI.getMiniApp(sparkId, mode)
      .then(app => {
        if (!cancelled) {
          setLoadedApp(app);
          setLoadError(false);
          onResize?.();
        }
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => { cancelled = true; };
  }, [sparkId, hasInlineContent, current?.mode, onResize]);

  const content = useMemo<SparkTemplateContent | null>(() => {
    if (hasInlineContent) {
      if (inlineJsx?.trim() && !inlineHtml?.trim() && !inlineCss?.trim() && !inlineJs?.trim()) {
        return { jsx: inlineJsx };
      }
      if (inlineJs?.trim() && !inlineHtml?.trim() && !inlineCss?.trim()) {
        return { js: inlineJs };
      }
      const html = combineSparkHtml(inlineHtml, inlineCss, inlineJs);
      return html ? { html } : null;
    }
    if (!loadedApp) return null;
    if (loadedApp.source?.html || loadedApp.source?.ui_js) {
      const html = combineSparkHtml(loadedApp.source.html, loadedApp.source.css, loadedApp.source.ui_js);
      return html ? { html } : null;
    }
    if (loadedApp.compiled_html) {
      return { html: loadedApp.compiled_html };
    }
    return null;
  }, [hasInlineContent, inlineHtml, inlineCss, inlineJs, inlineJsx, loadedApp]);

  const pinned = pinnedAppIds.includes(sparkId);

  const handlePin = useCallback(() => {
    setPinned(sparkId, !pinned);
  }, [pinned, setPinned, sparkId]);

  const handleOpenScene = useCallback(() => {
    useSceneStore.getState().openScene(`miniapp:${sparkId}`);
  }, [sparkId]);

  const handlePopOut = useCallback(() => {
    const apiWithWindow = miniAppAPI as unknown as {
      openInWindow?: (id: string) => Promise<unknown>;
    };
    if (typeof apiWithWindow.openInWindow === 'function') {
      void apiWithWindow.openInWindow(sparkId).catch(() => {
        useSceneStore.getState().openScene(`miniapp:${sparkId}`);
      });
      return;
    }
    useSceneStore.getState().openScene(`miniapp:${sparkId}`);
  }, [sparkId]);

  const handleBridgeRequest = useCallback(async (request: SparkBridgeRequest): Promise<unknown> => {
    if (!isTauriRuntime()) {
      throw new Error('Host runtime is unavailable outside Flint Desktop');
    }
    if (request.namespace === 'storage') {
      const key = String(request.args[0] ?? '');
      if (request.method === 'get') {
        return miniAppAPI.hostCall(sparkId, 'storage.get', { key });
      }
      if (request.method === 'set') {
        return miniAppAPI.hostCall(sparkId, 'storage.set', { key, value: request.args[1] });
      }
    }
    if (request.namespace === 'db') {
      const sql = String(request.args[0] ?? '');
      const params = Array.isArray(request.args[1]) ? request.args[1] : [];
      if (request.method === 'query') {
        const res = await sparkRuntimeApi.query(sparkId, sql, params);
        return res.rows;
      }
      if (request.method === 'exec') {
        return sparkRuntimeApi.execute(sparkId, sql, params);
      }
    }
    throw new Error(`Unsupported inline Spark bridge call: ${request.namespace}.${request.method}`);
  }, [sparkId]);

  if (!content && !isStreaming) return null;

  const resolvedTitle = title?.trim() || loadedApp?.name?.trim() || sparkId;
  const status: SparkCardStatus = loadError ? 'error' : isStreaming ? 'running' : 'ready';

  return (
    <div data-testid="chat-inline-spark-preview" data-spark-id={sparkId}>
      <InlineSparkCard
        sparkId={sparkId}
        title={resolvedTitle}
        content={content ?? {}}
        status={status}
        permissions={extractSparkPermissions(loadedApp)}
        pinned={pinned}
        isStreaming={isStreaming}
        onPin={handlePin}
        onDock={handleOpenScene}
        onPopOut={handlePopOut}
        onBridgeRequest={handleBridgeRequest}
      />
    </div>
  );
};

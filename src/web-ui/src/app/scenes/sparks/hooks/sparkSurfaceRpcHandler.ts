/**
 * Handles Spark 3.0 multi-surface & bidirectional AI host RPC methods
 * (`surface.*`, `host.sendToActiveChat`, `host.saveMemory`) coming from a Spark iframe.
 */
import type { Spark, SparkSurfaceKind } from '@/infrastructure/api/service-api/SparkAPI';
import {
  MAX_KEEP_ALIVE_APPS,
  sanitizeSafeCoverUrl,
  useSparkSurfaceStore,
  type SparkPipCorner,
  type SparkSurfaceActionButton,
} from '../sparkSurfaceStore';
import { openSparkInStage, openSparkInTile } from '../sparkSurfaceLauncher';
import {
  closeSparkPipWindow,
  openSparkPipWindow,
  snapSparkPipWindow,
} from '../sparkPipClient';

const ISLAND_THROTTLE_MS = 65;
const lastIslandUpdateAt = new Map<string, number>();

export function parseSafeHttpUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  return parsed;
}

export function isHostAllowedByMediaDomains(
  hostname: string,
  mediaDomains?: readonly string[],
): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  if (!mediaDomains || mediaDomains.length === 0) {
    return true;
  }
  return mediaDomains.some((rawRule) => {
    const rule = rawRule.trim().toLowerCase().replace(/\.$/, '');
    if (!rule) return false;
    if (rule === '*') return true;
    if (rule.startsWith('*.')) {
      const base = rule.slice(2);
      return Boolean(base) && (host === base || host.endsWith(`.${base}`));
    }
    return host === rule;
  });
}

function isSparkOwnUrl(rawUrl: string, appId: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'spark:') return false;
  const host = parsed.hostname.toLowerCase();
  const safeId = appId.trim().toLowerCase();
  return host === `${safeId}.localhost` || host === `spark.${safeId}.localhost`;
}

function hasDeclaredSurfaceAccess(app: Spark, surface: SparkSurfaceKind): boolean {
  const declared = app.spark_surfaces?.surfaces;
  if (!declared || declared.length === 0) {
    return true;
  }
  return declared.includes(surface);
}

function validateExternalMediaUrl(
  app: Spark,
  rawUrl: string,
  methodLabel: string,
): { ok: true; normalizedUrl: string } | { ok: false; error: string } {
  if (app.spark_surfaces?.media_webview !== true) {
    return {
      ok: false,
      error: `Spark '${app.id}' must declare spark_surfaces.media_webview = true to use ${methodLabel} with external URLs`,
    };
  }
  const parsed = parseSafeHttpUrl(rawUrl);
  if (!parsed) {
    return {
      ok: false,
      error: `${methodLabel} requires a valid http(s):// URL without embedded credentials`,
    };
  }
  const domains = app.spark_surfaces?.media_domains;
  if (!isHostAllowedByMediaDomains(parsed.hostname, domains)) {
    return {
      ok: false,
      error: `Domain '${parsed.hostname}' is not in Spark '${app.id}' media_domains allowlist`,
    };
  }
  return { ok: true, normalizedUrl: parsed.toString() };
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

const SAFE_ACCENT_HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

export function sanitizeAccentHex(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_ACCENT_HEX_RE.test(trimmed) ? trimmed : undefined;
}

function asNumberArray(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is number => typeof item === 'number' && Number.isFinite(item));
}
function parseActionButtons(value: unknown): SparkSurfaceActionButton[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result: SparkSurfaceActionButton[] = [];
  for (const raw of value.slice(0, 6)) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;
    const id = asString(rec.id).trim();
    const label = asString(rec.label).trim();
    if (!id || !label) continue;
    result.push({
      id,
      label,
      icon: asOptionalString(rec.icon) as SparkSurfaceActionButton['icon'],
      primary: rec.primary === true,
    });
  }
  return result.length > 0 ? result : undefined;
}

function parsePipCorner(value: unknown): SparkPipCorner | undefined {
  if (value === 'tl' || value === 'tr' || value === 'bl' || value === 'br') {
    return value;
  }
  return undefined;
}

export interface SparkSurfaceRpcContext {
  app: Spark;
  method: string;
  params: Record<string, unknown>;
  strictRuntime?: boolean;
  reply: (result: unknown) => void;
  replyError: (message: string) => void;
}

/**
 * Returns `true` if the method belongs to Spark 3.0 surface / host联动 RPC and was handled.
 */
export async function handleSparkSurfaceRpc(ctx: SparkSurfaceRpcContext): Promise<boolean> {
  const { app, method, params, strictRuntime = false, reply, replyError } = ctx;
  const appId = app.id;
  const fallbackTitle = app.display_name?.trim() || app.name || appId;

  switch (method) {
    case 'surface.mountTile': {
      openSparkInTile(appId, {
        title: asOptionalString(params.title) ?? fallbackTitle,
        focus: params.focus !== false,
        splitView: params.splitView !== false,
      });
      reply({ mounted: true, surface: 'tile' });
      return true;
    }

    case 'surface.openStage': {
      openSparkInStage(appId);
      reply({ opened: true, surface: 'stage' });
      return true;
    }

    case 'surface.openPip': {
      if (!hasDeclaredSurfaceAccess(app, 'pip')) {
        replyError(`Spark '${appId}' does not declare the 'pip' surface`);
        return true;
      }
      const requestedUrl = asOptionalString(params.url);
      let validatedUrl: string | undefined;
      if (requestedUrl) {
        if (/^https?:\/\//i.test(requestedUrl)) {
          const check = validateExternalMediaUrl(app, requestedUrl, 'surface.openPip');
          if (!check.ok) {
            replyError(check.error);
            return true;
          }
          validatedUrl = check.normalizedUrl;
        } else if (/^spark:\/\//i.test(requestedUrl)) {
          if (!isSparkOwnUrl(requestedUrl, appId)) {
            replyError(`surface.openPip spark:// URL must belong to Spark '${appId}'`);
            return true;
          }
          validatedUrl = requestedUrl;
        } else {
          replyError('surface.openPip only allows http(s):// or spark:// URLs');
          return true;
        }
      }
      await openSparkPipWindow({
        appId,
        title: asOptionalString(params.title) ?? fallbackTitle,
        url: validatedUrl,
        corner: parsePipCorner(params.corner),
        width: typeof params.width === 'number' ? params.width : undefined,
        height: typeof params.height === 'number' ? params.height : undefined,
      });
      reply({ opened: true, surface: 'pip' });
      return true;
    }

    case 'surface.snapPip': {
      const corner = parsePipCorner(params.corner);
      if (!corner) {
        replyError("surface.snapPip requires corner in 'tl' | 'tr' | 'bl' | 'br'");
        return true;
      }
      await snapSparkPipWindow(corner);
      reply({ snapped: true, corner });
      return true;
    }

    case 'surface.closePip': {
      await closeSparkPipWindow();
      reply({ closed: true });
      return true;
    }

    case 'media.openWebview': {
      const requestedUrl = asOptionalString(params.url);
      if (!requestedUrl) {
        replyError('media.openWebview requires a valid http(s):// URL');
        return true;
      }
      const check = validateExternalMediaUrl(app, requestedUrl, 'media.openWebview');
      if (!check.ok) {
        replyError(check.error);
        return true;
      }
      const { openContentInBestTarget } = await import('@/shared/services/workbenchContentService');
      const mediaTitle = asOptionalString(params.title) ?? `${fallbackTitle} · 媒体视口`;
      openContentInBestTarget(
        {
          type: 'browser',
          title: mediaTitle,
          data: {
            url: check.normalizedUrl,
            targetId: `spark-media-${appId}`,
          },
          metadata: {
            duplicateCheckKey: `spark-media:${appId}`,
            sparkId: appId,
          },
        },
        {
          resourceKey: `spark-media:${appId}`,
          splitView: true,
          focus: true,
        },
      );
      reply({ opened: true, url: check.normalizedUrl });
      return true;
    }

    case 'surface.updateIsland': {
      if (!hasDeclaredSurfaceAccess(app, 'island')) {
        replyError(`Spark '${appId}' does not declare the 'island' surface`);
        return true;
      }
      const now = Date.now();
      const prev = lastIslandUpdateAt.get(appId) ?? 0;
      const force = params.force === true || typeof params.playing === 'boolean' || Boolean(params.title);
      if (!force && now - prev < ISLAND_THROTTLE_MS) {
        reply({ throttled: true });
        return true;
      }
      lastIslandUpdateAt.set(appId, now);
      const coverUrl =
        params.coverUrl === '' || params.coverUrl === null
          ? ''
          : sanitizeSafeCoverUrl(asOptionalString(params.coverUrl));
      const lyricLine =
        params.lyricLine === '' || params.lyricLine === null
          ? ''
          : asOptionalString(params.lyricLine);
      const subtitle =
        params.subtitle === '' || params.subtitle === null
          ? ''
          : asOptionalString(params.subtitle);
      useSparkSurfaceStore.getState().updateIsland(appId, {
        title: asString(params.title, fallbackTitle),
        subtitle,
        lyricLine,
        coverUrl,
        accentHex: sanitizeAccentHex(params.accentHex),
        playing: typeof params.playing === 'boolean' ? params.playing : undefined,
        progress: typeof params.progress === 'number' ? params.progress : undefined,
        timeText: asOptionalString(params.timeText),
        spectrum: asNumberArray(params.spectrum),
        actions: parseActionButtons(params.actions),
        collapsed: typeof params.collapsed === 'boolean' ? params.collapsed : undefined,
      });
      reply({ ok: true });
      return true;
    }

    case 'surface.clearIsland': {
      useSparkSurfaceStore.getState().clearIsland(appId);
      reply({ ok: true });
      return true;
    }

    case 'surface.updateSidebarWidget': {
      if (!hasDeclaredSurfaceAccess(app, 'sidebar_widget')) {
        replyError(`Spark '${appId}' does not declare the 'sidebar_widget' surface`);
        return true;
      }
      const actions = parseActionButtons(params.primaryAction ? [params.primaryAction] : undefined);
      const coverUrl =
        params.coverUrl === '' || params.coverUrl === null
          ? ''
          : sanitizeSafeCoverUrl(asOptionalString(params.coverUrl));
      const lyricLine =
        params.lyricLine === '' || params.lyricLine === null
          ? ''
          : asOptionalString(params.lyricLine);
      const subtitle =
        params.subtitle === '' || params.subtitle === null
          ? ''
          : asOptionalString(params.subtitle);
      useSparkSurfaceStore.getState().updateSidebarWidget(appId, {
        title: asString(params.title, fallbackTitle),
        subtitle,
        lyricLine,
        coverUrl,
        accentHex: sanitizeAccentHex(params.accentHex),
        playing: typeof params.playing === 'boolean' ? params.playing : undefined,
        progress: typeof params.progress === 'number' ? params.progress : undefined,
        spectrum: asNumberArray(params.spectrum),
        primaryAction: actions?.[0],
      });
      reply({ ok: true });
      return true;
    }

    case 'surface.clearSidebarWidget': {
      useSparkSurfaceStore.getState().clearSidebarWidget(appId);
      reply({ ok: true });
      return true;
    }

    case 'surface.setKeepAlive': {
      const enabled = params.enabled !== false;
      const reason = asOptionalString(params.reason) ?? 'audio';
      if (enabled) {
        if (app.spark_surfaces?.background_audio !== true) {
          replyError(
            `Spark '${appId}' must declare spark_surfaces.background_audio = true to enable background keep-alive`,
          );
          return true;
        }
        const current = useSparkSurfaceStore.getState().keepAliveApps;
        if (!current[appId] && Object.keys(current).length >= MAX_KEEP_ALIVE_APPS) {
          replyError(
            `Background keep-alive slot limit (${MAX_KEEP_ALIVE_APPS}) reached; stop another background Spark first`,
          );
          return true;
        }
      }
      useSparkSurfaceStore.getState().setKeepAlive(appId, enabled, reason);
      reply({ appId, keepAlive: enabled, reason });
      return true;
    }

    case 'host.sendToActiveChat': {
      if (app.permissions?.agent?.enabled !== true) {
        replyError(`Spark '${appId}' does not have agent permission to send messages to active chat`);
        return true;
      }
      const text = asString(params.text).trim();
      if (!text) {
        replyError('host.sendToActiveChat requires non-empty text');
        return true;
      }
      const [{ FlowChatManager }, { flowChatStore }] = await Promise.all([
        import('@/flow_chat/services/FlowChatManager'),
        import('@/flow_chat/store/FlowChatStore'),
      ]);
      const activeSessionId = flowChatStore.getState().activeSessionId ?? undefined;
      if (!activeSessionId) {
        replyError('No active chat session available');
        return true;
      }
      const requestedSessionId = asOptionalString(params.sessionId)?.trim();
      if (requestedSessionId && requestedSessionId !== activeSessionId) {
        replyError('host.sendToActiveChat cannot target a different chat session');
        return true;
      }
      const sessionId = activeSessionId;
      const displayText = asOptionalString(params.displayText) ?? `【来自 ${fallbackTitle}】\n${text}`;
      await FlowChatManager.getInstance().sendMessage(
        `【来自 Spark「${fallbackTitle}」】\n${text}`,
        sessionId,
        displayText,
      );
      reply({ sent: true, sessionId });
      return true;
    }

    case 'host.saveMemory': {
      if (strictRuntime && app.permissions?.agent?.enabled !== true) {
        replyError(`Spark '${appId}' does not have agent permission to write host memory`);
        return true;
      }
      const text = asString(params.text).trim();
      if (!text) {
        replyError('host.saveMemory requires non-empty text');
        return true;
      }
      const { createMemoryWorkbenchApi } = await import('@/features/memory-workbench/memoryWorkbenchApi');
      const memoryApi = createMemoryWorkbenchApi();
      const scopeRaw = asOptionalString(params.scope);
      const scope = scopeRaw === 'project' || scopeRaw === 'assistant' ? scopeRaw : 'global';
      const title = asOptionalString(params.title) ?? `Spark · ${fallbackTitle}`;
      const entry = await memoryApi.rememberMemory({
        text: text.slice(0, 2000),
        scope,
        title,
      });
      reply({ saved: true, id: entry.id, scope: entry.scope });
      return true;
    }

    default:
      return false;
  }
}

/**
 * Handles Spark 3.0 multi-surface & bidirectional AI host RPC methods
 * (`surface.*`, `host.sendToActiveChat`, `host.saveMemory`) coming from a Spark iframe.
 */
import type { MiniApp } from '@/infrastructure/api/service-api/MiniAppAPI';
import {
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

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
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
  app: MiniApp;
  method: string;
  params: Record<string, unknown>;
  reply: (result: unknown) => void;
  replyError: (message: string) => void;
}

/**
 * Returns `true` if the method belongs to Spark 3.0 surface / host联动 RPC and was handled.
 */
export async function handleSparkSurfaceRpc(ctx: SparkSurfaceRpcContext): Promise<boolean> {
  const { app, method, params, reply, replyError } = ctx;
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
      const requestedUrl = asOptionalString(params.url);
      if (requestedUrl && !/^https?:\/\//i.test(requestedUrl) && !/^spark:\/\//i.test(requestedUrl)) {
        replyError('surface.openPip only allows http(s):// or spark:// URLs');
        return true;
      }
      await openSparkPipWindow({
        appId,
        title: asOptionalString(params.title) ?? fallbackTitle,
        url: requestedUrl,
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
      if (!requestedUrl || !/^https?:\/\//i.test(requestedUrl)) {
        replyError('media.openWebview requires a valid http(s):// URL');
        return true;
      }
      const { openContentInBestTarget } = await import('@/shared/services/workbenchContentService');
      const mediaTitle = asOptionalString(params.title) ?? `${fallbackTitle} · 媒体视口`;
      openContentInBestTarget(
        {
          type: 'browser',
          title: mediaTitle,
          data: {
            url: requestedUrl,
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
      reply({ opened: true, url: requestedUrl });
      return true;
    }

    case 'surface.updateIsland': {
      const now = Date.now();
      const prev = lastIslandUpdateAt.get(appId) ?? 0;
      const force = params.force === true || typeof params.playing === 'boolean' || Boolean(params.title);
      if (!force && now - prev < ISLAND_THROTTLE_MS) {
        reply({ throttled: true });
        return true;
      }
      lastIslandUpdateAt.set(appId, now);
      useSparkSurfaceStore.getState().updateIsland(appId, {
        title: asString(params.title, fallbackTitle),
        subtitle: asOptionalString(params.subtitle),
        accentHex: asOptionalString(params.accentHex),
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
      const actions = parseActionButtons(params.primaryAction ? [params.primaryAction] : undefined);
      useSparkSurfaceStore.getState().updateSidebarWidget(appId, {
        title: asString(params.title, fallbackTitle),
        subtitle: asOptionalString(params.subtitle),
        accentHex: asOptionalString(params.accentHex),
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
      useSparkSurfaceStore.getState().setKeepAlive(appId, enabled, reason);
      reply({ appId, keepAlive: enabled, reason });
      return true;
    }

    case 'host.sendToActiveChat': {
      const text = asString(params.text).trim();
      if (!text) {
        replyError('host.sendToActiveChat requires non-empty text');
        return true;
      }
      const [{ FlowChatManager }, { flowChatStore }] = await Promise.all([
        import('@/flow_chat/services/FlowChatManager'),
        import('@/flow_chat/store/FlowChatStore'),
      ]);
      const sessionId =
        asOptionalString(params.sessionId) ?? flowChatStore.getState().activeSessionId ?? undefined;
      if (!sessionId) {
        replyError('No active chat session available');
        return true;
      }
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

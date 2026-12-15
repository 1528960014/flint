/**
 * Spark 3.0 Agent Tools registry and invoker.
 *
 * Bridges declared `spark_surfaces.agent_tools` metadata with live `MiniAppAgentBridge`
 * surfaces (stage, tile, or keep-alive host) so AI assistants can discover and invoke
 * Spark actions seamlessly — waking an idle Spark in the background slot when needed.
 */
import type { SparkAgentToolSpec } from '@/infrastructure/api/service-api/SparkAPI';
import { useMiniAppStore } from '../miniAppStore';
import {
  deliverSparkSurfaceAction,
  useSparkSurfaceStore,
} from '../sparkSurfaceStore';
import {
  getMiniAppAgentSurface,
  waitForMiniAppAgentSurface,
} from './miniAppAgentSurfaceRegistry';

export interface DiscoveredSparkAgentTool {
  appId: string;
  appName: string;
  toolName: string;
  description: string;
  parameters?: Record<string, unknown>;
  live: boolean;
}

export interface InvokeSparkAgentToolOptions {
  autoWake?: boolean;
  timeoutMs?: number;
}

export interface InvokeSparkAgentToolResult {
  appId: string;
  toolName: string;
  transport: 'agent-bridge' | 'surface-action';
  result: unknown;
}

let toolRequestSeq = 0;

export function listDiscoveredSparkAgentTools(): DiscoveredSparkAgentTool[] {
  const apps = useMiniAppStore.getState().apps;
  const discovered: DiscoveredSparkAgentTool[] = [];

  for (const app of apps) {
    const appName = app.display_name?.trim() || app.name || app.id;
    const liveSurface = getMiniAppAgentSurface(app.id);
    const liveActions = new Set(liveSurface?.bridge.actions ?? []);
    const seen = new Set<string>();

    const manifestTools: SparkAgentToolSpec[] = app.spark_surfaces?.agent_tools ?? [];
    for (const spec of manifestTools) {
      if (!spec.name?.trim() || seen.has(spec.name)) continue;
      seen.add(spec.name);
      discovered.push({
        appId: app.id,
        appName,
        toolName: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        live: Boolean(liveSurface?.ready && (liveActions.size === 0 || liveActions.has(spec.name))),
      });
    }

    for (const actionName of liveActions) {
      if (seen.has(actionName)) continue;
      seen.add(actionName);
      discovered.push({
        appId: app.id,
        appName,
        toolName: actionName,
        description: `${appName} live bridge action (${actionName})`,
        live: Boolean(liveSurface?.ready),
      });
    }
  }

  return discovered;
}

async function waitForBridgeAnnouncement(
  appId: string,
  budgetMs: number,
): Promise<ReturnType<typeof getMiniAppAgentSurface>> {
  const deadline = Date.now() + Math.max(0, budgetMs);
  let surface = getMiniAppAgentSurface(appId);
  while (surface && (!surface.bridge.announced || !surface.bridge.capabilities.includes('act'))) {
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
    surface = getMiniAppAgentSurface(appId);
  }
  return surface;
}

export async function invokeSparkAgentTool(
  appId: string,
  toolName: string,
  params: Record<string, unknown> = {},
  options: InvokeSparkAgentToolOptions = {},
): Promise<InvokeSparkAgentToolResult> {
  const timeoutMs = options.timeoutMs ?? 8000;
  let surface = getMiniAppAgentSurface(appId);

  if (!surface && options.autoWake !== false) {
    useSparkSurfaceStore.getState().setKeepAlive(appId, true, 'agent-tool');
    const wakeStartedAt = Date.now();
    try {
      surface = await waitForMiniAppAgentSurface(appId, timeoutMs);
      const remainingMs = Math.min(1500, Math.max(0, timeoutMs - (Date.now() - wakeStartedAt)));
      if (surface && (!surface.bridge.announced || !surface.bridge.capabilities.includes('act')) && remainingMs > 0) {
        surface = await waitForBridgeAnnouncement(appId, remainingMs);
      }
    } catch {
      // Fall back to queued surface action if the app does not announce an agent bridge.
      surface = getMiniAppAgentSurface(appId);
    }
  }

  if (surface?.bridge.announced && surface.bridge.capabilities.includes('act')) {
    const requestId = `spark-tool-${++toolRequestSeq}-${Date.now()}`;
    const response = await surface.bridge.act(
      requestId,
      { type: toolName, params },
      timeoutMs,
    );
    return {
      appId,
      toolName,
      transport: 'agent-bridge',
      result: response.result,
    };
  }

  const delivered = deliverSparkSurfaceAction(appId, {
    action: toolName,
    payload: params,
  });
  return {
    appId,
    toolName,
    transport: 'surface-action',
    result: { delivered, queued: !delivered },
  };
}

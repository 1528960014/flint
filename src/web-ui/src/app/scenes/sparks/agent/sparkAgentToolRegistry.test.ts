// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMiniAppStore } from '../miniAppStore';
import { useSparkSurfaceStore } from '../sparkSurfaceStore';
import {
  registerMiniAppAgentSurface,
  updateMiniAppAgentSurfaceStatus,
} from './miniAppAgentSurfaceRegistry';
import {
  invokeSparkAgentTool,
  listDiscoveredSparkAgentTools,
} from './sparkAgentToolRegistry';
import {
  MINIAPP_AGENT_BRIDGE_READY_TYPE,
  MINIAPP_AGENT_BRIDGE_REQUEST_TYPE,
  MINIAPP_AGENT_BRIDGE_RESPONSE_TYPE,
  MINIAPP_AGENT_SCHEMA_VERSION,
} from './miniAppAgentProtocol';

function dispatchIframeMessage(sourceWindow: Window, data: Record<string, unknown>): void {
  const event = new MessageEvent('message', { data });
  Object.defineProperty(event, 'source', { value: sourceWindow });
  window.dispatchEvent(event);
}

describe('Spark 3.0 M4 agent_tools bidirectional discovery and invocation', () => {
  beforeEach(() => {
    useSparkSurfaceStore.getState().resetAll();
    useMiniAppStore.getState().setApps([]);
  });

  it('discovers tools from both manifest spark_surfaces.agent_tools and live bridge announcements', () => {
    useMiniAppStore.getState().setApps([
      {
        id: 'flint-wave',
        name: 'Flint Wave',
        description: 'Music player',
        icon: 'music',
        category: 'media',
        tags: ['music'],
        version: 1,
        created_at: 1,
        updated_at: 1,
        permissions: {},
        spark_surfaces: {
          surfaces: ['stage', 'tile', 'island', 'sidebar_widget', 'command'],
          background_audio: true,
          agent_tools: [
            { name: 'wave.play', description: '开始播放音乐' },
            { name: 'wave.next', description: '切换下一首' },
          ],
        },
      },
    ]);

    const fakeWindow = { postMessage: vi.fn() } as unknown as Window;
    const fakeIframe = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement;
    const unregister = registerMiniAppAgentSurface({
      appId: 'flint-wave',
      iframe: fakeIframe,
      strictRuntime: false,
      ready: true,
    });

    dispatchIframeMessage(fakeWindow, {
      type: MINIAPP_AGENT_BRIDGE_READY_TYPE,
      schemaVersion: MINIAPP_AGENT_SCHEMA_VERSION,
      appId: 'flint-wave',
      capabilities: ['observe', 'act'],
      actions: ['wave.play', 'wave.next', 'wave.setVolume'],
    });

    const tools = listDiscoveredSparkAgentTools();
    expect(tools.map((t) => t.toolName)).toEqual(['wave.play', 'wave.next', 'wave.setVolume']);
    expect(tools.every((t) => t.live)).toBe(true);

    unregister();
  });

  it('invokes live Spark agent tools over MiniAppAgentBridge and returns structured result', async () => {
    const fakeWindow = {
      postMessage: vi.fn((payload: Record<string, unknown>) => {
        if (payload.type === MINIAPP_AGENT_BRIDGE_REQUEST_TYPE) {
          queueMicrotask(() => {
            dispatchIframeMessage(fakeWindow, {
              type: MINIAPP_AGENT_BRIDGE_RESPONSE_TYPE,
              schemaVersion: MINIAPP_AGENT_SCHEMA_VERSION,
              requestId: payload.requestId,
              ok: true,
              value: { track: 'Amber Desk Rain', playing: true },
            });
          });
        }
      }),
    } as unknown as Window;
    const fakeIframe = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement;
    const unregister = registerMiniAppAgentSurface({
      appId: 'flint-wave',
      iframe: fakeIframe,
      strictRuntime: false,
      ready: true,
    });
    updateMiniAppAgentSurfaceStatus('flint-wave', { ready: true });

    dispatchIframeMessage(fakeWindow, {
      type: MINIAPP_AGENT_BRIDGE_READY_TYPE,
      schemaVersion: MINIAPP_AGENT_SCHEMA_VERSION,
      appId: 'flint-wave',
      capabilities: ['observe', 'act'],
      actions: ['wave.next'],
    });

    const res = await invokeSparkAgentTool('flint-wave', 'wave.next', { step: 1 });
    expect(res.transport).toBe('agent-bridge');
    expect(res.result).toEqual({ track: 'Amber Desk Rain', playing: true });

    unregister();
  });

  it('wakes an idle Spark via SparkKeepAliveHost and queues surface action if bridge is absent', async () => {
    const res = await invokeSparkAgentTool(
      'flint-notes',
      'notes.append',
      { text: '明天上午复盘实验数据' },
      { autoWake: true, timeoutMs: 20 },
    );

    expect(useSparkSurfaceStore.getState().keepAliveApps['flint-notes']?.reason).toBe('agent-tool');
    expect(res.transport).toBe('surface-action');
    expect(useSparkSurfaceStore.getState().pendingCommands['flint-notes']?.[0]).toMatchObject({
      action: 'notes.append',
      payload: { text: '明天上午复盘实验数据' },
    });
  });
});

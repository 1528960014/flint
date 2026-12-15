/**
 * useMiniAppBridge — handles postMessage JSON-RPC from the Spark iframe:
 * worker.call → JS Worker, dialog.open/save/message → Tauri dialog,
 * ai.* → Host AI client, agent.* → Host agent bridge (hidden subagent runs),
 * deck.renderPage → hidden host WebView slide rasterization (export),
 * chat.* → floating session bubble composer claims and session focus,
 * clipboard.* → Host navigator.clipboard.
 * Also handles openbitfun/request-appearance and pushes Appearance changes to the iframe.
 */
import { useLayoutEffect, useRef, useEffect, useState, RefObject } from 'react';
import { sparkAPI } from '@/infrastructure/api/service-api/SparkAPI';
import {
  getDownloadDir,
  openDesktopDialog as dialogOpen,
  saveDesktopDialog as dialogSave,
  showDesktopMessage as dialogMessage,
} from '@/infrastructure/desktop-host';
import type { Spark } from '@/infrastructure/api/service-api/SparkAPI';
import { useCurrentWorkspace } from '@/infrastructure/contexts/WorkspaceContext';
import { useAppearance } from '@/infrastructure/appearance';
import { buildMiniAppAppearancePayload } from '../utils/buildMiniAppAppearancePayload';
import { api } from '@/infrastructure/api/service-api/ApiClient';
import { useI18n } from '@/infrastructure/i18n';
import type { MiniAppRunScope } from '../customization/miniAppCustomizationTypes';
import { systemAPI } from '@/infrastructure/api/service-api/SystemAPI';
import { workspaceAPI } from '@/infrastructure/api';
import {
  useMiniAppStore,
  MINIAPP_COMPOSER_MESSAGE_EVENT,
  MINIAPP_COMPOSER_DRAFT_EVENT,
  MINIAPP_COMPOSER_FOCUS_EVENT,
  normalizeMiniAppBubbleCustomization,
  type MiniAppComposerMessageDetail,
} from '../miniAppStore';
import {
  acceptMiniAppComposerMessage,
  completeMiniAppComposerMessage,
  rejectPendingMiniAppComposerMessages,
} from '../miniAppComposerMessages';
import { shouldOpenMiniAppAgentRunInMainScene } from './miniAppAgentVisibility';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { openMainSession } from '@/flow_chat/services/sessionActivation';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { beginMiniAppOperation, isMiniAppClosing, trackMiniAppStream } from '../miniAppLifecycle';
import type { ImageContextData } from '@/infrastructure/api/service-api/ImageContextTypes';
import { handleSparkSurfaceRpc } from './sparkSurfaceRpcHandler';

interface JSONRPC {
  jsonrpc?: string;
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface AiStreamPayload {
  appId: string;
  streamId: string;
  type: 'chunk' | 'done' | 'error';
  data: Record<string, unknown>;
}

/** Distinguishes runners of the same app (installed app vs. draft preview). */
let composerTokenSeq = 0;

// WindowProxy survives in-frame navigation. Pin tuple-origin deliveries to the
// runner's declared entry origin and never retarget an in-flight reply through the ref.
// Legacy sandboxed Blob entries have no serializable target origin: this load fence
// does not turn their shared "null" origin into a per-document credential.
function bindSparkFrame(
  ref: RefObject<HTMLIFrameElement>,
  frame: HTMLIFrameElement,
  appId: string,
  onRetire: () => void,
) {
  const peer = frame.contentWindow;
  const src = frame.getAttribute('src');
  const sandbox = frame.getAttribute('sandbox');
  const entry = frame.dataset.sparkOrigin;
  let origin: string | undefined;
  let initialDocument: Document | null = null;

  if (entry && frame.dataset.appId === appId && src) {
    try {
      const base = new URL(entry);
      const url = new URL(src, frame.ownerDocument.baseURI);
      const host = (base.protocol === 'spark:' ? '' : 'spark.') + appId.toLowerCase() + '.localhost';
      if (['http:', 'https:', 'spark:'].includes(base.protocol) && base.host.toLowerCase() === host
        && url.protocol === base.protocol && url.host === base.host) {
        origin = base.protocol + '//' + base.host;
      }
    } catch { /* No bridge for an invalid entry URL. */ }
  } else if (frame.dataset.appId === appId && src?.startsWith('blob:')
    && sandbox != null && !sandbox.split(/\s+/).includes('allow-same-origin')) {
    origin = 'null';
  } else if (sandbox === null && !entry && !frame.dataset.appId) {
    // A directly readable, host-owned frame can be checked by Document identity.
    initialDocument = frame.contentDocument;
    if (initialDocument) {
      const url = new URL(initialDocument.URL);
      if (url.origin !== 'null') origin = url.origin;
    }
  }

  let retired = false;
  let loaded = false;
  let heardFromFrame = false;
  const current = () => !retired && ref.current === frame && frame.isConnected
    && peer !== null && frame.contentWindow === peer && frame.getAttribute('src') === src
    && frame.getAttribute('sandbox') === sandbox
    && (initialDocument ? frame.contentDocument === initialDocument : origin !== undefined);
  function retire() {
    if (retired) return;
    retired = true;
    frame.removeEventListener('load', onLoad);
    onRetire();
  }
  function onLoad() {
    // MiniAppRunner gives every host-requested entry a new iframe (keyed by URL).
    // A second load of the same element must not silently re-arm its bridge.
    if (loaded) retire();
    loaded = true;
  }
  frame.addEventListener('load', onLoad);
  return {
    frame, current, retire,
    accepts(event: MessageEvent) {
      if (!current() || event.source !== peer || (origin !== undefined && event.origin !== origin)) return false;
      heardFromFrame = true;
      return true;
    },
    send(message: unknown) {
      if (!current() || !heardFromFrame || !peer) return false;
      peer.postMessage(message, origin && origin !== 'null' ? origin : '*');
      return true;
    },
  };
}

export function useMiniAppBridge(
  iframeRef: RefObject<HTMLIFrameElement>,
  app: Spark,
  runScope: MiniAppRunScope,
  strictRuntime = false,
  boundWorkspacePath?: string | null,
) {
  const [bridgeReady, setBridgeReady] = useState(false);
  const surfaceScope = useRef(getActiveSurfaceScope()).current;
  const { workspacePath } = useCurrentWorkspace();
  const { current: currentAppearance } = useAppearance();
  const { currentLanguage } = useI18n('scenes/spark');
  const appearanceRef = useRef(currentAppearance);
  appearanceRef.current = currentAppearance;
  const workspacePathRef = useRef(boundWorkspacePath === undefined ? workspacePath : boundWorkspacePath);
  workspacePathRef.current = boundWorkspacePath === undefined ? workspacePath : boundWorkspacePath;
  const localeRef = useRef(currentLanguage);
  localeRef.current = currentLanguage;

  const runScopeRef = useRef<MiniAppRunScope>(runScope);
  runScopeRef.current = runScope;
  // Whether this app opts out of the JS Worker. When true, framework primitive
  // calls (fs.*/shell.*/os.*/net.*) are routed to the host directly via
  // `miniapp_host_call`, so the app does not require Bun/Node at runtime.
  // `storage.*` and any custom user RPC method still go through `worker.call`,
  // but for `node.enabled = false` apps `storage.*` is served by the manager
  // (no worker), and any non-namespaced custom call will fail with a clear error.
  const nodeDisabledRef = useRef(app.permissions?.node?.enabled === false);
  const systemNotificationsAllowedRef = useRef(app.permissions?.notifications?.system === true);
  const agentEnabledRef = useRef(app.permissions?.agent?.enabled === true);
  const aiEnabledRef = useRef(app.permissions?.ai?.enabled === true);
  const strictRuntimeRef = useRef(strictRuntime);
  const hostPermissionsRef = useRef(app.permissions?.host);
  useLayoutEffect(() => {
    nodeDisabledRef.current = app.permissions?.node?.enabled === false;
    systemNotificationsAllowedRef.current = app.permissions?.notifications?.system === true;
    agentEnabledRef.current = app.permissions?.agent?.enabled === true;
    aiEnabledRef.current = app.permissions?.ai?.enabled === true;
    strictRuntimeRef.current = strictRuntime;
    hostPermissionsRef.current = app.permissions?.host;
  }, [
    app.id,
    app.permissions?.node?.enabled,
    app.permissions?.notifications?.system,
    app.permissions?.agent?.enabled,
    app.permissions?.ai?.enabled,
    app.permissions?.host,
    strictRuntime,
  ]);

  // Hidden agent sessions started by this iframe; used to filter the global
  // agentic:// event stream before forwarding events into the iframe.
  const agentSessionIdsRef = useRef<Set<string>>(new Set());
  const hydratedAgentSessionIdsRef = useRef<Set<string>>(new Set());

  // This runner's identity for bubble composer claims.
  const composerTokenRef = useRef<string>('');
  if (!composerTokenRef.current) {
    composerTokenSeq += 1;
    composerTokenRef.current = `${app.id}#${composerTokenSeq}`;
  }
  const deliveryRef = useRef<ReturnType<typeof bindSparkFrame> | null>(null);
  useLayoutEffect(() => {
    const frame = iframeRef.current;
    if (deliveryRef.current?.frame === frame) return;
    deliveryRef.current?.retire();
    deliveryRef.current = frame ? bindSparkFrame(iframeRef, frame, app.id, () => {
      agentSessionIdsRef.current.clear();
      hydratedAgentSessionIdsRef.current.clear();
      rejectPendingMiniAppComposerMessages(composerTokenRef.current, 'Spark document closed');
      useMiniAppStore.getState().releaseComposer(app.id, composerTokenRef.current);
    }) : null;
  });
  useLayoutEffect(() => () => {
    deliveryRef.current?.retire();
    deliveryRef.current = null;
  }, [iframeRef, app.id]);
  useLayoutEffect(() => {
    const handler = async (event: MessageEvent) => {
      const delivery = deliveryRef.current;
      if (!delivery?.accepts(event)) return;
      const msg = event.data as JSONRPC & { method?: string };
      if (!msg?.method) return;

      const { id, method, params = {} } = msg;
      const scope = runScopeRef.current;
      const appId = scope.appId;
      const reply = (result: unknown) =>
        delivery.send({ jsonrpc: '2.0', id, result });
      const replyError = (message: string) =>
        delivery.send({ jsonrpc: '2.0', id, error: { code: -32000, message } });

      if (!surfaceScope.isCurrent() || isMiniAppClosing(appId, surfaceScope)) {
        replyError('Spark is closing or its device surface is no longer active.');
        return;
      }

      if (method === 'openbitfun/request-appearance') {
        const payload = buildMiniAppAppearancePayload(appearanceRef.current);
        if (payload) delivery.send({ type: 'openbitfun:event', event: 'appearanceChange', payload });
        return;
      }

      if (method === 'openbitfun/request-locale') {
        // Reply with the current locale id (e.g. "zh-CN" / "en-US"). The Spark
        // can use this both as the initial value and to look up its own i18n bundle.
        reply({ locale: localeRef.current });
        delivery.send({ type: 'openbitfun:event', event: 'localeChange', payload: { locale: localeRef.current } });
        return;
      }

      const finishOperation = ['worker.call', 'agent.ensureSession', 'agent.run', 'ai.complete', 'ai.chat'].includes(method)
        ? beginMiniAppOperation(appId, surfaceScope) : undefined;
      try {
        if (method === 'worker.call') {
          const innerMethod = (params.method as string) ?? '';
          const innerParams = (params.params as Record<string, unknown>) ?? {};
          const ns = innerMethod.split('.')[0];
          const isHostPrimitive = ns === 'fs' || ns === 'shell' || ns === 'os' || ns === 'net';
          const isStorage = ns === 'storage';

          if (strictRuntimeRef.current && ns === 'os' && hostPermissionsRef.current?.system_info !== true) {
            replyError(`Spark '${appId}' does not have host.system_info permission.`);
            return;
          }
          if (strictRuntimeRef.current && ns === 'shell') {
            const args = innerParams.args;
            if (!Array.isArray(args) || args.length === 0 || args.some((item) => typeof item !== 'string')) {
              replyError('Marketplace MiniApps must call shell.exec with a non-empty string args array.');
              return;
            }
            if (typeof innerParams.command === 'string' && innerParams.command.trim()) {
              replyError('Marketplace MiniApps cannot execute shell command strings.');
              return;
            }
          }

          // For node-disabled apps, framework primitives go to the host directly
          // (no Bun/Node Worker required). Storage is served by the manager.
          // For node-enabled apps, keep the legacy path so user `worker.js` exports
          // (including overrides of fs/shell) continue to work.
          if (nodeDisabledRef.current) {
            if (isHostPrimitive) {
              const result = scope.kind === 'draft'
                ? await sparkAPI.draftHostCall(
                  appId,
                  scope.draftId,
                  innerMethod,
                  innerParams,
                  workspacePathRef.current || undefined,
                )
                : await sparkAPI.hostCall(
                  appId,
                  innerMethod,
                  innerParams,
                  workspacePathRef.current || undefined,
                );
              reply(result);
              return;
            }
            if (isStorage) {
              const subName = innerMethod.split('.')[1];
              const key = String(innerParams.key ?? '');
              if (subName === 'get') {
                const value = scope.kind === 'draft'
                  ? await sparkAPI.getDraftStorage(appId, scope.draftId, key)
                  : await sparkAPI.getStorage(appId, key);
                reply(value ?? null);
                return;
              }
              if (subName === 'set') {
                if (scope.kind === 'draft') {
                  await sparkAPI.setDraftStorage(appId, scope.draftId, key, innerParams.value ?? null);
                } else {
                  await sparkAPI.setStorage(appId, key, innerParams.value ?? null);
                }
                reply(null);
                return;
              }
              replyError(`Unknown storage method: ${innerMethod}`);
              return;
            }
            // Custom user RPC for an app without a worker — fail loudly so the dev
            // sees what's wrong instead of getting a generic worker-pool error.
            replyError(
              `Spark '${appId}' has node.enabled=false; cannot call custom worker method '${innerMethod}'. ` +
                `Either set node.enabled=true and ship a worker.js, or use a host primitive (fs.*/shell.*/os.*/net.*).`,
            );
            return;
          }

          const result = scope.kind === 'draft'
            ? await sparkAPI.draftWorkerCall(
              appId,
              scope.draftId,
              innerMethod,
              innerParams,
              workspacePathRef.current || undefined,
            )
            : await sparkAPI.workerCall(
              appId,
              innerMethod,
              innerParams,
              workspacePathRef.current || undefined,
            );
          reply(result);
          return;
        }
        if (method === 'dialog.open') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.dialog !== true) {
            replyError(`Spark '${appId}' does not have host.dialog permission.`);
            return;
          }
          reply(await dialogOpen(params as unknown as Parameters<typeof dialogOpen>[0]));
          return;
        }
        if (method === 'dialog.save') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.dialog !== true) {
            replyError(`Spark '${appId}' does not have host.dialog permission.`);
            return;
          }
          reply(await dialogSave(params as unknown as Parameters<typeof dialogSave>[0]));
          return;
        }
        if (method === 'dialog.message') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.dialog !== true) {
            replyError(`Spark '${appId}' does not have host.dialog permission.`);
            return;
          }
          reply(await dialogMessage(params as unknown as Parameters<typeof dialogMessage>[0]));
          return;
        }

        // ── AI commands ──────────────────────────────────────────────────────
        if (method === 'ai.complete') {
          if (strictRuntimeRef.current && !aiEnabledRef.current) {
            replyError(`Spark '${appId}' does not have AI permission.`);
            return;
          }
          const result = await sparkAPI.aiComplete(appId, (params.prompt as string) ?? '', {
            systemPrompt: params.systemPrompt as string | undefined,
            model: params.model as string | undefined,
            maxTokens: params.maxTokens as number | undefined,
            temperature: params.temperature as number | undefined,
          });
          reply(result);
          return;
        }
        if (method === 'ai.chat') {
          if (strictRuntimeRef.current && !aiEnabledRef.current) {
            replyError(`Spark '${appId}' does not have AI permission.`);
            return;
          }
          trackMiniAppStream(appId, String(params.streamId ?? ''), surfaceScope, true);
          const result = await sparkAPI.aiChat(
            appId,
            (params.messages as { role: 'user' | 'assistant'; content: string }[]) ?? [],
            (params.streamId as string) ?? '',
            {
              systemPrompt: params.systemPrompt as string | undefined,
              model: params.model as string | undefined,
              maxTokens: params.maxTokens as number | undefined,
              temperature: params.temperature as number | undefined,
            },
          );
          reply(result);
          return;
        }
        if (method === 'ai.cancel') {
          await sparkAPI.aiCancel(appId, (params.streamId as string) ?? '');
          reply(null);
          return;
        }
        if (method === 'ai.getModels') {
          if (strictRuntimeRef.current && !aiEnabledRef.current) {
            replyError(`Spark '${appId}' does not have AI permission.`);
            return;
          }
          const models = await sparkAPI.aiListModels(appId);
          reply(models);
          return;
        }

        // ── Agent bridge commands ────────────────────────────────────────────
        if (method.startsWith('agent.')) {
          if (!agentEnabledRef.current) {
            replyError(`Spark '${appId}' does not have agent permission (permissions.agent.enabled).`);
            return;
          }
          if (method === 'agent.ensureSession') {
            const result = await sparkAPI.agentEnsureSession(appId, {
              sessionId: params.sessionId as string | undefined,
              sessionName: params.sessionName as string | undefined,
              appDataWorkspace: String(params.appDataWorkspace ?? ''),
              enableTools: params.enableTools as boolean | undefined,
              model: typeof params.model === 'string' ? params.model : undefined,
            });
            if (!delivery.current()) return;
            surfaceScope.assertCurrent('bind Spark session');
            const sessionWasRegistered = flowChatStore
              .getState()
              .sessions
              .has(result.sessionId);
            if (!sessionWasRegistered) {
              flowChatStore.addExternalSession(
                result.sessionId,
                typeof params.sessionName === 'string' && params.sessionName.trim()
                  ? params.sessionName.trim()
                  : `Spark: ${appId}`,
                'Standard',
                result.workspacePath,
                {
                  sessionKind: 'miniapp',
                  isTransient: true,
                  agentBackedTransient: true,
                  workspaceId: result.workspaceId,
                },
              );
            }
            if (!result.created && !hydratedAgentSessionIdsRef.current.has(result.sessionId)) {
              // A failed restore must be retryable even after the transient UI
              // session was registered. Never acknowledge an empty history as
              // a successful topic restore or overwrite its durable pointer.
              await flowChatStore.loadSessionHistory(result.sessionId, { includeInternal: true });
              if (!delivery.current()) return;
              surfaceScope.assertCurrent('restore Spark session history');
            }
            hydratedAgentSessionIdsRef.current.add(result.sessionId);
            agentSessionIdsRef.current.add(result.sessionId);
            reply(result);
            return;
          }
          if (method === 'agent.run') {
            if (params.imageContexts !== undefined && !Array.isArray(params.imageContexts)) {
              replyError('agent.run: imageContexts must be an array when provided.');
              return;
            }
            if (params.contextFiles !== undefined && !Array.isArray(params.contextFiles)) {
              replyError('agent.run: contextFiles must be an array when provided.');
              return;
            }
            const requestedSessionId =
              typeof params.sessionId === 'string' ? params.sessionId : '';
            if (
              strictRuntimeRef.current
              && (
                !requestedSessionId
                || !agentSessionIdsRef.current.has(requestedSessionId)
              )
            ) {
              replyError(
                'Marketplace MiniApps must call agent.ensureSession first so the host can expose a visible session.',
              );
              return;
            }
            if (shouldOpenMiniAppAgentRunInMainScene(
              strictRuntimeRef.current,
              useMiniAppStore.getState().composerClaims[appId],
              composerTokenRef.current,
              requestedSessionId,
            )) {
              await openMainSession(requestedSessionId);
            }
            if (!delivery.current()) return;
            surfaceScope.assertCurrent('run Spark Agent');
            const result = await sparkAPI.agentRun(
              appId,
              (params.prompt as string) ?? '',
              workspacePathRef.current || undefined,
              {
                runId: params.runId as string | undefined,
                sessionName: params.sessionName as string | undefined,
                displayText:
                  typeof params.displayText === 'string' ? params.displayText : undefined,
                enableTools: params.enableTools as boolean | undefined,
                sessionId: params.sessionId as string | undefined,
                appDataWorkspace: params.appDataWorkspace as string | undefined,
                model: typeof params.model === 'string' ? params.model : undefined,
                contextFiles: params.contextFiles as
                  | Array<{ name: string; content: string }>
                  | undefined,
                imageContexts: params.imageContexts as ImageContextData[] | undefined,
              },
            );
            if (!delivery.current()) return;
            agentSessionIdsRef.current.add(result.sessionId);
            if (typeof params.chatRequestId === 'string') {
              acceptMiniAppComposerMessage(composerTokenRef.current, params.chatRequestId);
            }
            reply(result);
            return;
          }
          if (method === 'agent.cancel') {
            await sparkAPI.agentCancel(
              appId,
              (params.sessionId as string) ?? '',
              (params.turnId as string) ?? '',
            );
            reply(null);
            return;
          }
          if (method === 'agent.turnText') {
            const result = await sparkAPI.agentTurnText(
              appId,
              (params.sessionId as string) ?? '',
              (params.turnId as string) ?? '',
            );
            reply(result);
            return;
          }
          if (method === 'agent.cancelStaleRuns') {
            const result = await sparkAPI.agentCancelStaleRuns(appId);
            reply(result);
            return;
          }
          replyError(`Unknown agent method: ${method}`);
          return;
        }

        // ── Floating bubble chat commands ────────────────────────────────────
        // Gated on agent permission: the composer claim exists so agentic
        // MiniApps can reuse the bubble as their input surface, and
        // focusSession only ever exposes sessions the Spark itself started.
        if (method.startsWith('chat.')) {
          if (!agentEnabledRef.current) {
            replyError(`Spark '${appId}' does not have agent permission (permissions.agent.enabled).`);
            return;
          }
          if (strictRuntimeRef.current && hostPermissionsRef.current?.chat_composer !== true) {
            replyError(`Spark '${appId}' does not have host.chat_composer permission.`);
            return;
          }
          if (method === 'chat.claimComposer') {
            const customization = normalizeMiniAppBubbleCustomization(params);
            useMiniAppStore.getState().claimComposer(appId, {
              surfaceId: surfaceScope.surfaceId,
              token: composerTokenRef.current,
              // Keep the flat placeholder for older bubble consumers while the
              // richer host-rendered presentation lives under customization.
              placeholder: customization?.composer?.placeholder,
              customization,
            });
            reply(null);
            return;
          }
          if (method === 'chat.releaseComposer') {
            rejectPendingMiniAppComposerMessages(
              composerTokenRef.current,
              'Spark released the floating chat composer before the message completed',
            );
            useMiniAppStore.getState().releaseComposer(appId, composerTokenRef.current);
            reply(null);
            return;
          }
          if (method === 'chat.clearSession') {
            useMiniAppStore.getState().clearComposerSession(appId, composerTokenRef.current);
            reply(null);
            return;
          }
          if (method === 'chat.setComposerDraft') {
            // Only the runner that currently holds the composer may pop the
            // bubble open — a background runner must not steal focus.
            const claim = useMiniAppStore.getState().composerClaims[appId];
            if (claim?.token !== composerTokenRef.current) {
              replyError('chat.setComposerDraft: this Spark does not hold the bubble composer.');
              return;
            }
            window.dispatchEvent(
              new CustomEvent(MINIAPP_COMPOSER_DRAFT_EVENT, {
                detail: {
                  token: composerTokenRef.current,
                  text: String(params.text ?? ''),
                  sessionId: claim.sessionId,
                },
              }),
            );
            reply(null);
            return;
          }
          if (method === 'chat.focusSession') {
            const sessionId = String(params.sessionId ?? '');
            if (!sessionId || !agentSessionIdsRef.current.has(sessionId)) {
              replyError(
                'chat.focusSession: unknown session. Only sessions this Spark started via agent.run can be focused.',
              );
              return;
            }
            const claim = useMiniAppStore.getState().composerClaims[appId];
            if (claim?.token !== composerTokenRef.current) {
              replyError('chat.focusSession: this Spark does not hold the bubble composer.');
              return;
            }
            // Binding and revealing are separate: focusing the same session must
            // still restore a conversation the user previously hid.
            useMiniAppStore.getState().setComposerSession(
              appId,
              composerTokenRef.current,
              sessionId,
            );
            window.dispatchEvent(new CustomEvent(MINIAPP_COMPOSER_FOCUS_EVENT, {
              detail: { appId, token: composerTokenRef.current, sessionId, surfaceId: surfaceScope.surfaceId },
            }));
            reply(null);
            return;
          }
          if (method === 'chat.completeUserMessage') {
            const requestId = String(params.requestId ?? '').trim();
            if (!requestId) {
              replyError('chat.completeUserMessage: requestId is required.');
              return;
            }
            const completed = completeMiniAppComposerMessage(
              composerTokenRef.current,
              requestId,
              typeof params.error === 'string' ? params.error : undefined,
            );
            reply({ completed });
            return;
          }
          replyError(`Unknown chat method: ${method}`);
          return;
        }

        // ── Deck export commands ─────────────────────────────────────────────
        if (method === 'deck.renderPage') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.deck_render !== true) {
            replyError(`Spark '${appId}' does not have host.deck_render permission.`);
            return;
          }
          const result = await sparkAPI.renderSlidePage(appId, {
            html: String(params.html ?? ''),
            format: String(params.format ?? 'png'),
            width: params.width as number | undefined,
            height: params.height as number | undefined,
          });
          reply(result);
          return;
        }

        // ── Clipboard commands ───────────────────────────────────────────────
        if (method === 'clipboard.writeText') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.clipboard_write !== true) {
            replyError(`Spark '${appId}' does not have host.clipboard_write permission.`);
            return;
          }
          await navigator.clipboard.writeText((params.text as string) ?? '');
          reply(null);
          return;
        }
        if (method === 'clipboard.readText') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.clipboard_read !== true) {
            replyError(`Spark '${appId}' does not have host.clipboard_read permission.`);
            return;
          }
          const text = await navigator.clipboard.readText();
          reply(text);
          return;
        }

        if (method === 'system.openExternal') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.open_external !== true) {
            replyError(`Spark '${appId}' does not have host.open_external permission.`);
            return;
          }
          const url = String(params.url ?? '');
          let parsed: URL;
          try {
            parsed = new URL(url);
          } catch {
            replyError('Invalid URL.');
            return;
          }
          if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
            replyError('Only http(s) URLs can be opened.');
            return;
          }
          await systemAPI.openExternal(parsed.toString());
          reply(null);
          return;
        }

        if (method === 'system.revealInFolder') {
          if (strictRuntimeRef.current && hostPermissionsRef.current?.reveal_in_folder !== true) {
            replyError(`Spark '${appId}' does not have host.reveal_in_folder permission.`);
            return;
          }
          // When `path` is omitted, open the system Downloads folder.
          let targetPath = String(params.path ?? '');
          if (!targetPath) {
            targetPath = await getDownloadDir();
          }
          if (!targetPath) {
            replyError('Could not determine the folder to open.');
            return;
          }
          await workspaceAPI.revealInExplorer(targetPath);
          reply(null);
          return;
        }

        if (method === 'notifications.system') {
          if (!systemNotificationsAllowedRef.current) {
            replyError(`Spark '${appId}' does not have notifications.system permission.`);
            return;
          }
          await systemAPI.sendSystemNotification(
            String(params.title ?? ''),
            params.body == null ? undefined : String(params.body),
          );
          reply(null);
          return;
        }

        if (method.startsWith('bus.')) {
          const result = await sparkAPI.busCall(appId, method, params);
          reply(result);
          return;
        }

        if (await handleSparkSurfaceRpc({ app, method, params, reply, replyError })) {
          return;
        }

        replyError(`Unknown method: ${method}`);
      } catch (error) {
        if (method === 'ai.chat') trackMiniAppStream(appId, String(params.streamId ?? ''), surfaceScope, false);
        replyError(typeof error === 'string' ? error : String(error));
      } finally {
        finishOperation?.();
      }
    };
    window.addEventListener('message', handler);
    setBridgeReady(true);
    return () => {
      window.removeEventListener('message', handler);
    };
  }, [iframeRef, surfaceScope]);

  useEffect(() => {
    const payload = buildMiniAppAppearancePayload(currentAppearance);
    if (payload) deliveryRef.current?.send({ type: 'openbitfun:event', event: 'appearanceChange', payload });
  }, [currentAppearance, iframeRef]);

  // Push locale changes to the iframe so MiniApps can re-render their UI strings
  // without reloading. MiniApps subscribe via `app.on('localeChange', fn)`.
  useEffect(() => {
    if (!bridgeReady) return;
    deliveryRef.current?.send({ type: 'openbitfun:event', event: 'localeChange', payload: { locale: currentLanguage } });
  }, [bridgeReady, currentLanguage, iframeRef]);

  // Forward submissions from the shared floating ChatInput into the iframe as
  // `chat:userMessage` (consumed via app.chat.onUserMessage). The Spark gets
  // the standard composer's display text and contexts as well as normalized
  // model text; it never owns a parallel input implementation.
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<MiniAppComposerMessageDetail>).detail;
      // Match on the claim token, not the app ID: the installed app and its
      // draft preview share an ID, and both listen here.
      if (!detail || detail.token !== composerTokenRef.current) return;
      if (!surfaceScope.isCurrent() || isMiniAppClosing(app.id, surfaceScope)) {
        rejectPendingMiniAppComposerMessages(composerTokenRef.current, 'Spark is closing or its device surface is no longer active');
        return;
      }
      if (typeof detail.text !== 'string') return;
      const currentClaim = useMiniAppStore.getState().composerClaims[app.id];
      if (currentClaim?.token !== composerTokenRef.current
        || (detail.sessionId && currentClaim?.sessionId !== detail.sessionId)) {
        if (detail.requestId) {
          completeMiniAppComposerMessage(
            composerTokenRef.current,
            detail.requestId,
            'The Spark conversation changed before the message was delivered',
          );
        }
        return;
      }
      const payload = {
        text: detail.text,
        ...(detail.displayText !== undefined ? { displayText: detail.displayText } : {}),
        ...(detail.contexts !== undefined ? { contexts: detail.contexts } : {}),
        ...(detail.imageContexts !== undefined ? { imageContexts: detail.imageContexts } : {}),
        ...(detail.composerPresentation !== undefined
          ? { composerPresentation: detail.composerPresentation }
          : {}),
        ...(detail.sessionId !== undefined ? { sessionId: detail.sessionId } : {}),
        ...(detail.workspacePath !== undefined ? { workspacePath: detail.workspacePath } : {}),
        ...(detail.requestId !== undefined ? { requestId: detail.requestId } : {}),
        ...(detail.source !== undefined ? { source: detail.source } : {}),
      };
      if (!deliveryRef.current?.send({ type: 'openbitfun:event', event: 'chat:userMessage', payload }) && detail.requestId) {
        completeMiniAppComposerMessage(composerTokenRef.current, detail.requestId, 'Spark document is no longer available');
      }
    };
    window.addEventListener(MINIAPP_COMPOSER_MESSAGE_EVENT, handler);
    return () => {
      window.removeEventListener(MINIAPP_COMPOSER_MESSAGE_EVENT, handler);
    };
  }, [app.id, iframeRef, surfaceScope]);

  // Listen for AI stream events from Tauri and forward them to the iframe.
  useEffect(() => {
    const currentAppId = app.id;
    const unlisten = api.listen<AiStreamPayload>('spark://ai-stream', (payload) => {
      if (payload.appId === app.id && (payload.type === 'done' || payload.type === 'error')) {
        trackMiniAppStream(app.id, payload.streamId, surfaceScope, false);
      }
      if (payload.appId !== currentAppId) return;
      deliveryRef.current?.send(
        {
          type: 'openbitfun:event',
          event: 'ai:stream',
          payload: {
            streamId: payload.streamId,
            type: payload.type,
            data: payload.data,
          },
        },
      );
    });

    return () => {
      unlisten();
    };
  }, [app.id, iframeRef, surfaceScope]);

  // Forward agentic:// events for Spark-owned hidden agent sessions into the
  // iframe as 'agent:event' (consumed via app.agent.onEvent in the SDK).
  useEffect(() => {
    if (app.permissions?.agent?.enabled !== true) return;

    const forwardedEvents = [
      'dialog-turn-started',
      'model-round-started',
      'model-round-completed',
      'text-chunk',
      'tool-event',
      'dialog-turn-completed',
      'dialog-turn-failed',
      'dialog-turn-cancelled',
      'token-usage-updated',
      'subagent-session-linked',
    ];

    const unlistenSubagentLink = api.listen<{
      sessionId?: string;
      parentSessionId?: string;
    }>('agentic://subagent-session-linked', (payload) => {
      if (!payload?.sessionId || !payload?.parentSessionId) return;
      if (!agentSessionIdsRef.current.has(payload.parentSessionId)) return;
      agentSessionIdsRef.current.add(payload.sessionId);
    });

    const unlisteners = forwardedEvents.map((eventName) =>
      api.listen<{ sessionId?: string; parentSessionId?: string; [key: string]: unknown }>(
        `agentic://${eventName}`,
        (payload) => {
          const eventSessionId = payload?.sessionId;
          if (!eventSessionId) return;
          const parentSessionId = payload.parentSessionId;
          const ownsSession =
            agentSessionIdsRef.current.has(eventSessionId)
            || (eventName === 'subagent-session-linked'
              && typeof parentSessionId === 'string'
              && agentSessionIdsRef.current.has(parentSessionId));
          if (!ownsSession) return;
          deliveryRef.current?.send(
            {
              type: 'openbitfun:event',
              event: 'agent:event',
              payload: { sourceEvent: eventName, ...payload },
            },
          );
        },
      ),
    );

    return () => {
      unlistenSubagentLink();
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [app.id, app.permissions?.agent?.enabled, iframeRef]);

  // Listen for Worker push events and forward them to the iframe.
  useEffect(() => {
    const currentAppId = app.id;
    const eventName = `spark://worker-event:${currentAppId}`;
    const unlisten = api.listen<{ appId: string; event: string; data: unknown }>(
      eventName,
      (payload) => {
        deliveryRef.current?.send(
          {
            type: 'openbitfun:event',
            event: 'worker:event',
            payload: {
              event: payload.event,
              data: payload.data,
            },
          },
        );
      },
    );

    const busEventName = `spark://bus-event:${currentAppId}`;
    const unlistenBus = api.listen<Record<string, unknown>>(
      busEventName,
      (payload) => {
        deliveryRef.current?.send(
          {
            type: 'openbitfun:event',
            event: 'bus:event',
            payload,
          },
        );
      },
    );

    return () => {
      unlisten();
      unlistenBus();
    };
  }, [app.id, iframeRef]);

  return bridgeReady;
}

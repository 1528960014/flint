import { createElement } from 'react';
import { Input } from '@openbitfun/ui';
import { confirmDialog } from '@/infrastructure/confirm-dialog';
import { getActiveSurfaceScope } from '@/infrastructure/peer-device/deviceSurface';
import { captureContentScope, openContentInBestTarget } from '@/shared/services/workbenchContentService';
import { isGlobalOverlaySceneId } from '@/app/scenes/registry';
import { useSceneStore } from '@/app/stores/sceneStore';
import { useSettingsStore } from '@/app/scenes/settings/settingsStore';
import { sessionPaneLayoutStore } from '@/app/scenes/session/sessionPaneLayoutStore';
import { flowChatStore } from '@/flow_chat/store/FlowChatStore';
import { flowChatManager } from '@/flow_chat/services/FlowChatManager';
import { workspaceManager } from '@/infrastructure/services/business/workspaceManager';
import { notificationService } from '@/shared/notification-system';
import type { ProductActionId } from './productActionCatalog';

export interface ProductActionActivationOptions {
  behavior?: 'open' | 'toggle';
  t?: (key: string, options?: Record<string, unknown>) => string;
}

export async function activateProductAction(
  actionId: ProductActionId,
  options: ProductActionActivationOptions = {},
): Promise<void> {
  const sceneStore = useSceneStore.getState();

  switch (actionId) {
    case 'session.new':
      window.dispatchEvent(new CustomEvent('toolbar-create-session'));
      return;
    case 'project.open': {
      const { pickWorkspaceDirectory } = await import(
        '@/infrastructure/peer-device/pickWorkspaceDirectory'
      );
      const selected = await pickWorkspaceDirectory({
        title: options.t?.('header.selectProjectDirectory') ?? 'Open project',
      });
      if (selected) await workspaceManager.openWorkspace(selected);
      return;
    }
    case 'project.new':
      window.dispatchEvent(new Event('nav:new-project'));
      return;
    case 'surface.browser.open': {
      // The preview needs a URL; an empty tab has no editable address bar.
      const surface = getActiveSurfaceScope();
      const scope = captureContentScope();
      const addressHint = options.t?.('nav.search.browserAddress') ?? 'Enter an HTTP or HTTPS address to preview.';
      let address = '';
      const confirmed = await confirmDialog({
        title: options.t?.('nav.search.actions.openBrowser') ?? 'Open browser',
        message: addressHint,
        preview: createElement(Input, {
          type: 'url', 'aria-label': addressHint, placeholder: 'https://',
          onValueChange: value => { address = value.trim(); },
        }),
      });
      if (!confirmed || !surface.isCurrent()) return;
      let url: URL;
      try {
        url = new URL(address);
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Unsupported URL');
      } catch {
        notificationService.info(addressHint, { duration: 3500 });
        return;
      }
      openContentInBestTarget({
        type: 'browser', title: options.t?.('scenes.browser') ?? 'Browser',
        data: { url: url.href },
      }, { scope, resourceKey: 'browser-panel:' + url.href, isCurrent: surface.isCurrent });
      return;
    }
    case 'surface.terminal.open': {
      window.dispatchEvent(new CustomEvent('terminal-create-requested'));
      return;
    }
    case 'surface.files.open':
      sceneStore.openScene('file-viewer');
      return;
    case 'surface.agents.open':
      sceneStore.openScene('agents');
      return;
    case 'surface.skills.open':
      sceneStore.openScene('skills');
      return;
    case 'surface.ecosystemCompatibility.open':
      useSettingsStore.getState().openDestination({ pageId: 'data.backup', sectionId: 'external-import' });
      sceneStore.openScene('settings');
      return;
    case 'surface.miniapps.open':
      sceneStore.openScene('sparks');
      return;
    case 'surface.todos.open':
      sceneStore.openScene('todos');
      return;
    case 'settings.open':
      sceneStore.openScene('settings');
      return;
    case 'settings.memory-workbench.open':
      useSettingsStore.getState().openDestination({ pageId: 'ai.memory', sectionId: 'memory-workbench' });
      sceneStore.openScene('settings');
      return;
    case 'settings.shortcuts.open':
      useSettingsStore.getState().openDestination({
        pageId: 'application.input', sectionId: 'shortcuts',
      });
      sceneStore.openScene('settings');
      return;
    case 'session.inspector.toggle':
      if (isGlobalOverlaySceneId(sceneStore.activeTabId)) {
        sceneStore.returnToWorkbench();
      }
      sessionPaneLayoutStore.getState().toggleContent();
      return;
    case 'session.compact': {
      const sessionId = flowChatStore.getState().activeSessionId;
      if (!sessionId) {
        notificationService.info(
          options.t?.('nav.search.errors.noActiveSession') ?? 'No active conversation to compact',
          { duration: 3500 },
        );
        return;
      }
      const result = await flowChatManager.compactSession(sessionId);
      if (!result.accepted) {
        notificationService.error(options.t?.('nav.search.errors.compactFailed') ?? 'Failed to compact the conversation', { duration: 5000 });
      }
      return;
    }
  }
}

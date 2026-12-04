/**
 * SCENE_TAB_REGISTRY — static definitions for all scene tab types.
 *
 * Rules:
 *  - Every explicitly opened scene remains open until the user closes it.
 *  - pinned = true: stays ahead of regular tabs while open.
 *  - closable = false: protected from manual close; pinning is independent.
 *  - Scene ids are unique, while Mini Apps use one id per app instance.
 */

import React from 'react';
import { Icon, type IconName } from '@openbitfun/ui';
import {
  House,
  Users,
  Boxes,
  CalendarClock,
  Cable,
  Radar,
  SlidersHorizontal,
} from 'lucide-react';
import type { SceneTabDef, SceneTabIcon, SceneTabId } from '../components/SceneBar/types';
import { getSceneViewId } from '../components/SceneBar/types';
import { parseProjectResourceTarget } from './project-resources/projectResourceTarget';
import { moduleRegistry, WORKBENCH_MODULE_ID, TASKS_MODULE_ID, SETTINGS_MODULE_ID, pluginModule } from './modules';
import './extensions/localPlugins';

function catalogSceneIcon(name: IconName): SceneTabIcon {
  return function CatalogSceneIcon() {
    return React.createElement(Icon, { name, size: 'lg', 'aria-hidden': true });
  };
}

function moduleScene(id: SceneTabId, moduleId: string, overrides?: Partial<SceneTabDef>): SceneTabDef {
  const definition = moduleRegistry.getSnapshot().find(entry => entry.definition.id === moduleId)!.definition;
  return { id, label: definition.label, labelKey: definition.labelKey, Icon: catalogSceneIcon(definition.icon),
    pinned: false, singleton: true, defaultOpen: false, ...overrides };
}

export const SCENE_TAB_REGISTRY: SceneTabDef[] = [
  {
    id: 'personal-overview',
    label: 'Home',
    labelKey: 'nav.items.personalOverview',
    Icon: House,
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  moduleScene('session', WORKBENCH_MODULE_ID, { label: 'Session', labelKey: 'scenes.aiAgent', pinned: true, closable: true }),
  {
    id: 'terminal' as SceneTabId,
    label: 'Terminal',
    Icon: catalogSceneIcon('terminal'),
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  {
    id: 'git' as SceneTabId,
    label: 'Git',
    Icon: catalogSceneIcon('git'),
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  moduleScene('settings', SETTINGS_MODULE_ID),
  {
    id: 'agents' as SceneTabId,
    label: 'Agents',
    labelKey: 'scenes.agents',
    Icon: Users,
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  {
    id: 'assistant' as SceneTabId,
    label: 'Assistant',
    labelKey: 'shared:agents.Claw',
    Icon: SlidersHorizontal,
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  {
    id: 'super-agent' as SceneTabId,
    label: 'Command Center',
    labelKey: 'scenes.superAgent',
    Icon: Radar,
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  {
    id: 'skills' as SceneTabId,
    label: 'Skills',
    labelKey: 'scenes.skills',
    Icon: catalogSceneIcon('extension'),
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  {
    id: 'ecosystem-compatibility' as SceneTabId,
    label: 'External Import',
    labelKey: 'nav.items.ecosystemCompatibility',
    Icon: Cable,
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  {
    id: 'miniapps' as SceneTabId,
    label: 'Sparks',
    labelKey: 'scenes.miniApps',
    Icon: Boxes,
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  {
    id: 'browser' as SceneTabId,
    label: 'Browser',
    labelKey: 'scenes.browser',
    Icon: catalogSceneIcon('browser'),
    pinned: false,
    singleton: true,
    defaultOpen: false,
  },
  moduleScene('todos', TASKS_MODULE_ID, { label: 'Automations', labelKey: 'scenes.todos', Icon: CalendarClock }),
];

export function getSceneDef(id: SceneTabId): SceneTabDef | undefined {
  if (id.startsWith('plugin:')) {
    const moduleId = id.slice('plugin:'.length);
    const plugin = pluginModule(moduleId);
    return plugin && plugin.placement !== 'drawer' && moduleRegistry.isEnabled(moduleId)
      ? moduleScene(id, moduleId) : undefined;
  }
  if (parseProjectResourceTarget(id)) {
    return { id, label: 'Project resources', labelKey: 'nav.workspaces.actions.projectResources',
      Icon: catalogSceneIcon('folder'), pinned: false, singleton: false, defaultOpen: false };
  }
  return SCENE_TAB_REGISTRY.find(d => d.id === getSceneViewId(id));
}

/**
 * Global navigation pages occupy the full viewport when opened standalone and
 * should not pile up as persistent top-bar capsules alongside work surfaces.
 */
const GLOBAL_OVERLAY_SCENE_IDS = new Set<string>([
  'personal-overview',
  'super-agent',
  'agents',
  'assistant',
  'skills',
  'miniapps',
  'todos',
  'settings',
  'ecosystem-compatibility',
  'profile',
]);

export function isGlobalOverlaySceneId(id: SceneTabId | null | undefined): boolean {
  if (!id) return false;
  return GLOBAL_OVERLAY_SCENE_IDS.has(getSceneViewId(id));
}

/** Shared closeability policy for the scene store and every tab interaction. */
export function isSceneTabClosable(def: SceneTabDef | undefined): boolean {
  return def !== undefined && def.closable !== false;
}

/** Dynamic scene def for a MiniApp tab (used by SceneBar and useSceneManager). */
export function getMiniAppSceneDef(appId: string, appName?: string): SceneTabDef {
  const id: SceneTabId = `miniapp:${appId}`;
  return {
    id,
    label: appName ?? appId,
    Icon: catalogSceneIcon('mini-app'),
    pinned: false,
    closable: true,
    singleton: false,
    defaultOpen: false,
  };
}

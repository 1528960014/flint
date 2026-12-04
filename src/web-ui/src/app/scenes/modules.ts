import { createFlintModuleRegistry, type FlintModuleDefinition } from '@/core/modules/moduleRegistry';
import type { FlintPluginDeclaration } from '@/core/modules/panelSpec';

export type FlintPluginModule = FlintModuleDefinition & {
  kind: 'plugin';
  source: 'builtin' | 'local';
  panel?: FlintPluginDeclaration['panel'];
};

type FlintBuiltinModule = FlintModuleDefinition & { kind: 'builtin' };
export type FlintModule = FlintBuiltinModule | FlintPluginModule;

export const WORKBENCH_MODULE_ID = 'builtin.workbench';
export const TASKS_MODULE_ID = 'builtin.todos';
export const CODE_REVIEW_MODULE_ID = 'builtin.code-review';
export const SETTINGS_MODULE_ID = 'builtin.settings';
export const CHECKLIST_MODULE_ID = 'plugin.flint-checklist';

export const moduleRegistry = createFlintModuleRegistry<FlintModule>([
  { kind: 'builtin', id: WORKBENCH_MODULE_ID, label: 'Workbench', labelKey: 'common:modules.workbench', icon: 'session', placement: 'rail', required: true, defaultEnabled: true },
  { kind: 'builtin', id: TASKS_MODULE_ID, label: 'Tasks & Orchestration', labelKey: 'common:modules.tasks', icon: 'clock', placement: 'rail', required: true, defaultEnabled: true },
  { kind: 'builtin', id: CODE_REVIEW_MODULE_ID, label: 'Code Review', labelKey: 'common:modules.codeReview', icon: 'git-pull-request', placement: 'workbench-tab', required: true, defaultEnabled: true },
  { kind: 'builtin', id: SETTINGS_MODULE_ID, label: 'Settings', labelKey: 'shared:features.settings', icon: 'gear', placement: 'rail', required: true, defaultEnabled: true },
  { kind: 'plugin', source: 'builtin', id: CHECKLIST_MODULE_ID, label: 'Quick Checklist', labelKey: 'common:modules.checklist', icon: 'book-open', placement: 'workbench-tab', defaultEnabled: false },
]);

export function pluginModule(moduleId: string): Readonly<FlintPluginModule> | undefined {
  const definition = moduleRegistry.getSnapshot().find(entry => entry.definition.id === moduleId)?.definition;
  return definition?.kind === 'plugin' ? definition : undefined;
}

export function pluginSceneId(moduleId: string): `plugin:${string}` {
  return `plugin:${moduleId}`;
}

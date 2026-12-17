import { createSidebarRegistry, type SidebarContribution, type SidebarContext } from './sidebarRegistry';
import type { ProductActionId } from '@/app/global-search/productActionCatalog';
import type { SceneTabId } from '@/app/components/SceneBar/types';
import { moduleRegistry, TASKS_MODULE_ID } from '@/app/scenes/modules';

const tasksModule = moduleRegistry.getSnapshot().find(entry => entry.definition.id === TASKS_MODULE_ID)!.definition;

const localDesktopOnly = (context: SidebarContext) => context.isDesktop && !context.isPeer
  ? null : 'common:nav.customization.localDesktopOnly' as const;

function productPage(
  id: string, labelKey: SidebarContribution['labelKey'], icon: SidebarContribution['icon'],
  sceneId: SceneTabId, actionId: ProductActionId,
): SidebarContribution {
  return {
    id, labelKey, icon,
    isActive: context => context.activeSceneId === sceneId,
    open: async scope => {
      const { activateProductAction } = await import('@/app/global-search/productActionActivator');
      if (scope.isCurrent()) await activateProductAction(actionId);
    },
  };
}

function skillsPage(tab: 'installed' | 'discover'): SidebarContribution {
  return {
    id: `builtin.skills.${tab}`,
    labelKey: tab === 'installed' ? 'common:nav.items.skills' : 'common:nav.items.discoverSkills',
    icon: tab === 'installed' ? 'book-open' : 'search',
    isActive: context => context.activeSceneId === 'skills' && context.skillsTab === tab,
    unavailableReason: localDesktopOnly,
    open: async scope => {
      const [{ useSkillsSceneStore }, { useSceneStore }] = await Promise.all([
        import('@/app/scenes/skills/skillsSceneStore'), import('@/app/stores/sceneStore'),
      ]);
      if (!scope.isCurrent()) return;
      useSkillsSceneStore.getState().openNativeSkills(tab);
      useSceneStore.getState().openScene('skills');
    },
  };
}

export const sidebarRegistry = createSidebarRegistry([
  {
    id: 'builtin.assistants', labelKey: 'common:nav.items.assistants', icon: 'user',
    isActive: context => context.activeSceneId === 'assistant',
    open: async scope => {
      const [{ useNurseryStore }, { useSceneStore }] = await Promise.all([
        import('@/app/scenes/profile/nurseryStore'), import('@/app/stores/sceneStore'),
      ]);
      if (!scope.isCurrent()) return;
      useNurseryStore.getState().openGallery();
      useSceneStore.getState().openScene('assistant');
    },
  },
  {
    id: 'builtin.agents', labelKey: 'common:nav.items.agents', icon: 'users',
    isActive: context => context.activeSceneId === 'agents',
    open: async scope => {
      const [{ useAgentsStore }, { useSceneStore }] = await Promise.all([
        import('@/app/scenes/agents/agentsStore'), import('@/app/stores/sceneStore'),
      ]);
      if (!scope.isCurrent()) return;
      const agents = useAgentsStore.getState();
      agents.openHome();
      agents.setSearchQuery('');
      agents.setAgentFilterLevel('all');
      agents.setAgentFilterType('all');
      useSceneStore.getState().openScene('agents');
    },
  },
  {
    ...productPage('builtin.miniapps', 'common:nav.items.miniApps', 'mini-app', 'sparks', 'surface.miniapps.open'),
    isActive: context =>
      context.activeSceneId === 'sparks'
      || (typeof context.activeSceneId === 'string' && context.activeSceneId.startsWith('spark:')),
  },
  skillsPage('installed'),
  productPage(tasksModule.id, 'common:nav.items.todos', tasksModule.icon, 'todos', 'surface.todos.open'),
  skillsPage('discover'),
  {
    id: 'builtin.collab-room',
    labelKey: 'common:collabRoom.title',
    icon: 'users',
    isActive: context => context.activeSceneId === 'collab-room',
    open: async scope => {
      const { useSceneStore } = await import('@/app/stores/sceneStore');
      if (scope.isCurrent()) {
        useSceneStore.getState().openScene('collab-room');
      }
    },
  },
]);

import { compose, type Location } from './catalog/pagesComposer';
import { requestSettingsNavigation } from '@/infrastructure/config/settingsDraftRegistry';
import type { InteractionMotion } from '@/shared/utils/motionPreference';
import { create } from 'zustand';
import { resolveSettingsDestination, type SettingsDestinationInput } from './settingsDestination';
import { DEFAULT_SETTINGS_PAGE_ID } from './settingsRegistry';
import type {
  SettingsPageId,
  SettingsSectionId,
  SettingsViewId
} from './settingsTypes';

interface SettingsState {
  location?: Location;
  activePageId: SettingsPageId;
  activeViewId: SettingsViewId | null;
  activeSectionId: SettingsSectionId | null;
  navigationRequestId: number;
  pageTransitionTarget: SettingsPageId | null;
  pageTransitionMotion: InteractionMotion;
  pageTransitionSequence: number;
  openDestination: (destination: SettingsDestinationInput, motion?: InteractionMotion, location?: Location) => void;
  openPage: (pageId: SettingsPageId, motion?: InteractionMotion) => void;
  setActiveView: (viewId: SettingsViewId) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  activePageId: DEFAULT_SETTINGS_PAGE_ID,
  activeViewId: null,
  activeSectionId: null,
  navigationRequestId: 0,
  pageTransitionTarget: null,
  pageTransitionMotion: 'instant',
  pageTransitionSequence: 0,
  searchQuery: '',

  openDestination: (destination, motion = 'instant', location) => {
    const resolvedDestination = resolveSettingsDestination(destination);
    const nextViewId = resolvedDestination.viewId ?? null;
    const current = get();
    const before = compose({
      pageId: current.activePageId,
      viewId: current.activeViewId ?? undefined,
      sectionId: current.activeSectionId ?? undefined,
    }, current.location);
    const after = compose(resolvedDestination, location);
    const leavingEditor = current.activePageId !== resolvedDestination.pageId
      || before.page !== after.page
      || before.subPage !== after.subPage;
    requestSettingsNavigation(
      {
        pageId: current.activePageId,
        viewId: current.activeViewId ?? undefined,
        subPage: before.subPage,
      },
      leavingEditor ? null : {
        kind: 'settings',
        pageId: resolvedDestination.pageId,
        viewId: nextViewId ?? undefined,
        subPage: after.subPage,
      },
      () => set((state) => ({
        location, searchQuery: '',
        activePageId: resolvedDestination.pageId,
        activeViewId: nextViewId,
        activeSectionId: resolvedDestination.sectionId ?? null,
        navigationRequestId: state.navigationRequestId + 1,
        pageTransitionTarget: resolvedDestination.pageId,
        pageTransitionMotion: motion,
        pageTransitionSequence: state.pageTransitionSequence + 1,
      })),
    );
  },
  openPage: (pageId, motion = 'instant') => {
    get().openDestination({ pageId }, motion);
  },
  setActiveView: (viewId) => {
    const current = get();
    const before = compose({
      pageId: current.activePageId,
      viewId: current.activeViewId ?? undefined,
      sectionId: current.activeSectionId ?? undefined,
    }, current.location);
    const after = compose({
      pageId: current.activePageId,
      viewId,
    }, current.location);
    requestSettingsNavigation(
      {
        pageId: current.activePageId,
        viewId: current.activeViewId ?? undefined,
        subPage: before.subPage,
      },
      {
        kind: 'settings',
        pageId: current.activePageId,
        viewId,
        subPage: after.subPage,
      },
      () => set((state) => ({
        location: undefined,
        activeViewId: viewId,
        activeSectionId: null,
        navigationRequestId: state.navigationRequestId + 1,
      })),
    );
  },
  setSearchQuery: (query) => set({ searchQuery: query }),
}));

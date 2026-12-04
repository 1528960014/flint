import { create } from 'zustand';

export type NurseryPage = 'gallery' | 'chief' | 'assistant';

interface NurseryStoreState {
  page: NurseryPage;
  activeWorkspaceId: string | null;
  openGallery: () => void;
  openChief: () => void;
  openAssistant: (workspaceId: string) => void;
}

export const useNurseryStore = create<NurseryStoreState>((set) => ({
  page: 'gallery',
  activeWorkspaceId: null,
  openGallery: () => set({ page: 'gallery', activeWorkspaceId: null }),
  openChief: () => set({ page: 'chief', activeWorkspaceId: null }),
  openAssistant: (workspaceId) => set({ page: 'assistant', activeWorkspaceId: workspaceId }),
}));

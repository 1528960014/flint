import { create } from 'zustand';

/** The session shell projects only the visible inspector identity, not canvas state. */
export const useActiveInspectorSubagentSessionId = create<string | null>(() => null);

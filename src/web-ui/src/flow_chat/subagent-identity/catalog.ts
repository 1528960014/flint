// Keep the original session hash seed so subagent accent tokens remain deterministic
// across Web UI surfaces while artwork is rendered dynamically from character packs.
export const SUBAGENT_AVATAR_CATALOG_VERSION = 'subagent-identity-v1';

export const SUBAGENT_AVATAR_CATALOG = [
  { id: 'robot-01', index: 0 },
  { id: 'robot-02', index: 1 },
  { id: 'robot-03', index: 2 },
  { id: 'robot-04', index: 3 },
  { id: 'robot-05', index: 4 },
  { id: 'robot-06', index: 5 },
  { id: 'robot-07', index: 6 },
  { id: 'robot-08', index: 7 },
  { id: 'robot-09', index: 8 },
  { id: 'robot-10', index: 9 },
  { id: 'robot-11', index: 10 },
  { id: 'robot-12', index: 11 },
  { id: 'robot-13', index: 12 },
  { id: 'robot-14', index: 13 },
  { id: 'robot-15', index: 14 },
  { id: 'robot-16', index: 15 },
  { id: 'robot-17', index: 16 },
  { id: 'robot-18', index: 17 },
  { id: 'robot-19', index: 18 },
  { id: 'robot-20', index: 19 },
] as const;

export type SubagentAvatarId = typeof SUBAGENT_AVATAR_CATALOG[number]['id'];

export const SUBAGENT_AVATAR_IDS = SUBAGENT_AVATAR_CATALOG.map(item => item.id);

const avatarById = new Map<SubagentAvatarId, typeof SUBAGENT_AVATAR_CATALOG[number]>(
  SUBAGENT_AVATAR_CATALOG.map(item => [item.id, item]),
);

export function getSubagentAvatarDefinition(id: SubagentAvatarId) {
  return avatarById.get(id) ?? SUBAGENT_AVATAR_CATALOG[0];
}

// The draft guard remains synchronous and does not import the lazy editor islands.
export interface TabParticipant {
  save(): Promise<boolean>;
  discard(): void;
  retire(): void;
}
export const tabParticipants = new Map<number, TabParticipant>();
export function retireTab(id: number) {
  tabParticipants.get(id)?.retire();
  tabParticipants.delete(id);
}

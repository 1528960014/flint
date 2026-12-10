/** Small external store. Mutation lifetimes belong to the document, not its pane. */
export class Observable<T extends object> {
  private listeners = new Set<() => void>();
  constructor(protected state: T) {}
  readonly getSnapshot = () => this.state;
  readonly subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  protected publish(update: Partial<T>) {
    this.state = { ...this.state, ...update };
    this.listeners.forEach(notify => notify());
  }
}

/** Register this with the workbench's Save All / close guard in lane ⑤, not a second window listener. */
export interface DocumentSaveParticipant {
  subscribe(notify: () => void): () => void;
  getSnapshot(): { dirty: boolean; saving: boolean; revision: number };
  save(): Promise<void>;
  discard(): void;
}

/** Projection subscription for document-owned consumers (as opposed to pane rendering). */
export function observe<T, R>(
  {getSnapshot, subscribe}: {getSnapshot(): T; subscribe(fn:()=>void):()=>void},
  select: (state:T)=>R, changed: (value:R)=>void,
) {
  let previous=select(getSnapshot());
  return subscribe(()=>{
    const value=select(getSnapshot());
    if (!Object.is(value,previous)) { previous=value;changed(value); }
  });
}

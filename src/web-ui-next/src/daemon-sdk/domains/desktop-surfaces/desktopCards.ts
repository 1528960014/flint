/** Inspect before loading either renderer. A restricted route must not bootstrap the main shell. */
export type DesktopSurfaceRole =
  | { kind: 'main' }
  | { kind: 'desktop-card'; cardId: string }
  | { kind: 'restricted' };

export interface DesktopCardRecord {
  id: string;
  title: string;
  subtitle?: string;
  icon?: string;
  accent?: string;
  /** Forward-compatible template data, not executable renderer code. */
  template: Record<string, unknown>;
  data?: unknown;
  dataSource?: Record<string, unknown>;
  link?: string;
  size?: { width: number; height: number };
  position?: { x: number; y: number };
  visible: boolean;
  alwaysOnTop: boolean;
  desktopPinned?: boolean;
  desktopPinFailure?: string;
  desktopPinningSupported?: boolean;
  origin?: { sessionId?: string; agentType?: string; workspacePath?: string };
  createdAtMs: number;
  updatedAtMs: number;
  lastData?: { fetchedAtMs: number; value?: unknown; error?: string; warning?: string };
}

export interface DesktopCardList {
  enabled: boolean;
  cards: DesktopCardRecord[];
  desktopPinningSupported: boolean;
}

export type DesktopCardChangedPayload =
  | { cardId: string; card: DesktopCardRecord; deleted: false }
  | { cardId: string; card: null; deleted: true };

type OnChanged = (listener: (change: DesktopCardChangedPayload) => void) => () => void;

/** Restricted preload: all six card commands are bound to the issuing card. */
export interface DesktopCardClient {
  get(): Promise<DesktopCardRecord>;
  setVisible(visible: boolean): Promise<DesktopCardRecord>;
  setAlwaysOnTop(alwaysOnTop: boolean): Promise<DesktopCardRecord>;
  delete(): Promise<void>;
  refresh(): Promise<DesktopCardRecord>;
  setChecklistItem(itemId: string, done: boolean): Promise<DesktopCardRecord>;
  showMainWindow(): Promise<void>;
  /** Resolve the source session from a fresh read of this card, not caller input. */
  openSourceSession(): Promise<void>;
  onChanged: OnChanged;
}

/** Main preload only. Mutations return daemon receipts; no optimistic state or retries. */
export interface DesktopCardManager {
  list(): Promise<DesktopCardList>;
  get(cardId: string): Promise<DesktopCardRecord>;
  setVisible(cardId: string, visible: boolean): Promise<DesktopCardRecord>;
  setAlwaysOnTop(cardId: string, alwaysOnTop: boolean): Promise<DesktopCardRecord>;
  delete(cardId: string): Promise<void>;
  refresh(cardId: string): Promise<DesktopCardRecord>;
  setChecklistItem(cardId: string, itemId: string, done: boolean): Promise<DesktopCardRecord>;
  onChanged: OnChanged;
}

const CHANGED = 'desktop-card://changed';
const OPEN_SESSION = 'agent-companion://open-session';
type CardCommand = `desktop_card_${'get' | 'set_visible' | 'set_always_on_top' | 'delete' |
  'refresh' | 'set_checklist_item' | 'list'}`;

// Model only this lane's preload contract. Never acquire or export the full main SDK.
interface CardTransport {
  invoke(command: CardCommand | 'show_main_window', args?: { request: Record<string, unknown> }): Promise<unknown>;
  listen(event: typeof CHANGED, listener: (payload: unknown) => void): () => void;
  emit(event: typeof OPEN_SESSION, payload: { sessionId: string }): Promise<void>;
}

interface Surface {
  transport: CardTransport;
  site: string;
  cardId: string | null; // null only for a positively identified main preload
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTransport(value: unknown): value is CardTransport & Record<string, unknown> {
  return isObject(value) && typeof value.invoke === 'function' && typeof value.listen === 'function' &&
    typeof value.emit === 'function';
}

function isCardId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

function inspectSurface(): Surface | null {
  if (typeof window === 'undefined' || window.top !== window) return null;
  // contextBridge installs an own, read-only data property. Do not execute a page-supplied
  // getter or accept a mutable stand-in. Preload checks --flint-bridge-site *before*
  // exposing this property; Electron main separately authorizes the sender of every IPC.
  const descriptor = Object.getOwnPropertyDescriptor(window, '__FLINT_DESKTOP_HOST__');
  const host: unknown = descriptor?.value;
  if (descriptor?.writable !== false || descriptor.configurable || !isObject(host) ||
      host.host !== 'electron' || host.protocolVersion !== 1 || !isObject(host.window) ||
      host.window.supportsNativeControls !== true || !isTransport(host.transport)) return null;

  const url = new URL(window.location.href);
  if (url.username || url.password || !(url.protocol === 'file:' || url.protocol === 'http:' ||
      url.protocol === 'https:' || (url.protocol === 'flint:' && url.host === 'app'))) return null;
  const kinds = url.searchParams.getAll('openbitfunWindow');
  const ids = url.searchParams.getAll('cardId');
  url.search = url.hash = '';
  const site = url.href;
  const { window: controls, transport } = host;
  // v1 doesn't export argv.role: preload projects it into two different capability sets.
  // A label, a claimed role, or a query on its own must never promote a window.
  const kind = controls.label === 'main' ? 'main' : 'desktop-card';
  if ((host.role !== undefined && host.role !== kind) ||
      (controls.role !== undefined && controls.role !== kind)) return null;
  if (kind === 'main') {
    return !kinds.length && !ids.length && typeof transport.emitTo === 'function' &&
      typeof controls.listOpenWindows === 'function' ? { transport, site, cardId: null } : null;
  }
  const [id] = ids;
  if (kinds.length !== 1 || kinds[0] !== 'desktop-card' || ids.length !== 1 || !isCardId(id) ||
      controls.label !== `desktop-card-${id}` || 'emitTo' in transport || 'listOpenWindows' in controls ||
      typeof controls.startDragging !== 'function' || typeof controls.startResizeDragging !== 'function') return null;
  return { transport, site, cardId: id };
}

export function getDesktopSurfaceRole(): DesktopSurfaceRole {
  const surface = inspectSurface();
  if (!surface) return { kind: 'restricted' };
  return surface.cardId === null ? { kind: 'main' } : { kind: 'desktop-card', cardId: surface.cardId };
}

const optionalString = (v: unknown) => v === undefined || typeof v === 'string';
const optionalBool = (v: unknown) => v === undefined || typeof v === 'boolean';
const finite = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

/** Allow additional fields and future template kinds. Never infer an id from the request. */
function isCard(v: unknown): v is DesktopCardRecord {
  if (!isObject(v)) return false;
  const { origin, size, position, lastData } = v;
  return isCardId(v.id) && typeof v.title === 'string' && isObject(v.template) &&
    typeof v.visible === 'boolean' && typeof v.alwaysOnTop === 'boolean' &&
    finite(v.createdAtMs) && finite(v.updatedAtMs) &&
    [v.subtitle, v.icon, v.accent, v.link, v.desktopPinFailure].every(optionalString) &&
    optionalBool(v.desktopPinned) && optionalBool(v.desktopPinningSupported) &&
    (v.dataSource === undefined || isObject(v.dataSource)) &&
    (size === undefined || (isObject(size) && finite(size.width) && finite(size.height))) &&
    (position === undefined || (isObject(position) && finite(position.x) && finite(position.y))) &&
    (origin === undefined || (isObject(origin) && [origin.sessionId, origin.agentType, origin.workspacePath].every(optionalString))) &&
    (lastData === undefined || (isObject(lastData) && finite(lastData.fetchedAtMs) &&
      optionalString(lastData.error) && optionalString(lastData.warning)));
}

function parseChange(value: unknown, ownId: string | null): DesktopCardChangedPayload | null {
  if (!isObject(value) || !isCardId(value.cardId) || (ownId !== null && value.cardId !== ownId)) return null;
  const { cardId, deleted, card } = value;
  if (deleted === true && card === null) return { cardId, deleted, card };
  return deleted === false && isCard(card) && card.id === cardId ? { cardId, deleted, card } : null;
}

function bind(surface: Surface) {
  function isCurrent() {
    const now = inspectSurface();
    return now !== null && now.transport === surface.transport && now.cardId === surface.cardId && now.site === surface.site;
  }
  function current() {
    if (!isCurrent()) throw new Error('Desktop card window or route changed');
    return surface.transport;
  }
  async function request(command: CardCommand, args: Record<string, unknown>) {
    if (surface.cardId !== null && (command === 'desktop_card_list' || args.cardId !== surface.cardId)) {
      throw new Error('Desktop card request outside this window');
    }
    const receipt = await current().invoke(command, { request: args });
    current(); // Do not deliver results to a different route after an await.
    return receipt;
  }
  const onChanged: OnChanged = listener => {
    let active = true;
    const off = current().listen(CHANGED, payload => {
      if (!active || !isCurrent()) return;
      const change = parseChange(payload, surface.cardId);
      if (change) listener(change);
    });
    return () => {
      if (!active) return;
      active = false;
      off();
    };
  };
  return { current, request, onChanged };
}

function checkedId(id: string): string {
  if (!isCardId(id)) throw new Error('Invalid desktop card id');
  return id;
}

function checkedBool(value: boolean): boolean {
  if (typeof value !== 'boolean') throw new Error('Expected a desktop card boolean');
  return value;
}

function cardCommands({ request }: ReturnType<typeof bind>) {
  async function record(command: Exclude<CardCommand, 'desktop_card_list' | 'desktop_card_delete'>,
    id: string, fields?: Record<string, unknown>) {
    const value = await request(command, { ...fields, cardId: checkedId(id) });
    if (!isCard(value) || value.id !== id) throw new Error(`Invalid card receipt for ${command}`);
    return value;
  }
  return {
    get: (id: string) => record('desktop_card_get', id),
    setVisible: async (id: string, visible: boolean) =>
      record('desktop_card_set_visible', id, { visible: checkedBool(visible) }),
    setAlwaysOnTop: async (id: string, alwaysOnTop: boolean) =>
      record('desktop_card_set_always_on_top', id, { alwaysOnTop: checkedBool(alwaysOnTop) }),
    async delete(id: string) {
      const receipt = await request('desktop_card_delete', { cardId: checkedId(id) });
      if (receipt !== null) throw new Error('Invalid card receipt for desktop_card_delete');
    },
    // An updated record is not proof of an upstream fetch: preserve lastData (including
    // errors, warnings and timestamp-only HTTP snapshots) for the presentation layer.
    refresh: (id: string) => record('desktop_card_refresh', id),
    async setChecklistItem(id: string, itemId: string, done: boolean) {
      if (typeof itemId !== 'string' || !itemId.trim() || itemId !== itemId.trim()) throw new Error('Invalid checklist item id');
      return record('desktop_card_set_checklist_item', id, { itemId, done: checkedBool(done) });
    },
  };
}

export function createDesktopCardClient(): DesktopCardClient {
  const surface = inspectSurface();
  if (!surface || surface.cardId === null) throw new Error('Verified desktop card window required');
  const { cardId } = surface;
  const scope = bind(surface);
  const cards = cardCommands(scope);
  async function showMainWindow() {
    await scope.current().invoke('show_main_window');
    scope.current(); // Do not acknowledge the old document's action on a different route.
  }
  return {
    get: () => cards.get(cardId),
    setVisible: visible => cards.setVisible(cardId, visible),
    setAlwaysOnTop: alwaysOnTop => cards.setAlwaysOnTop(cardId, alwaysOnTop),
    delete: () => cards.delete(cardId),
    refresh: () => cards.refresh(cardId),
    setChecklistItem: (itemId, done) => cards.setChecklistItem(cardId, itemId, done),
    showMainWindow,
    async openSourceSession() {
      const { origin } = await cards.get(cardId);
      const sessionId = origin?.sessionId;
      if (!sessionId?.trim()) throw new Error('This desktop card has no source session');
      await scope.current().emit(OPEN_SESSION, { sessionId });
      await showMainWindow();
    },
    onChanged: scope.onChanged,
  };
}

export function createDesktopCardManager(): DesktopCardManager {
  const surface = inspectSurface();
  if (!surface || surface.cardId !== null) throw new Error('Verified main window required');
  const scope = bind(surface);
  return {
    ...cardCommands(scope),
    async list() {
      const value = await scope.request('desktop_card_list', {});
      if (!isObject(value) || typeof value.enabled !== 'boolean' || !Array.isArray(value.cards) ||
          !value.cards.every(isCard) || !optionalBool(value.desktopPinningSupported)) {
        throw new Error('Invalid desktop card list');
      }
      return { enabled: value.enabled, cards: value.cards, desktopPinningSupported: value.desktopPinningSupported === true };
    },
    onChanged: scope.onChanged,
  };
}

import type { IconName } from '@openbitfun/ui';

export type FlintModulePlacement = 'rail' | 'workbench-tab' | 'drawer';

export interface FlintModuleDefinition {
  id: string;
  label: string;
  labelKey?: `common:${string}` | `shared:${string}`;
  icon: IconName;
  placement: FlintModulePlacement;
  defaultEnabled: boolean;
  required?: boolean;
}

export type FlintModuleSnapshot<T> = readonly Readonly<{ definition: Readonly<T>; enabled: boolean }>[];

export const MODULE_PREFERENCES_KEY = 'flint:modules:v1';
const moduleIdPattern = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/;

export function isFlintModuleId(id: string): boolean {
  return id.length <= 96 && moduleIdPattern.test(id);
}

export function getControllerStorage(): Storage | undefined {
  try { return typeof window === 'undefined' ? undefined : window.localStorage; }
  catch { return undefined; }
}

/** Preferences are controller-local, not workspace configuration or peer state. */
export function createFlintModuleRegistry<T extends FlintModuleDefinition>(
  initial: readonly T[] = [],
  storage: Pick<Storage, 'getItem' | 'setItem'> | undefined = getControllerStorage(),
) {
  const modules = new Map<string, Readonly<T>>();
  const listeners = new Set<() => void>();
  let overrides = new Map<string, boolean>();
  let unreadable = false;
  try {
    const raw = storage?.getItem(MODULE_PREFERENCES_KEY);
    if (raw != null) {
      const saved: unknown = JSON.parse(raw);
      if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw new Error('Invalid module preferences');
      for (const [id, enabled] of Object.entries(saved)) {
        if (!isFlintModuleId(id) || typeof enabled !== 'boolean') throw new Error('Invalid module preference');
        overrides.set(id, enabled);
      }
    }
  } catch {
    overrides.clear();
    unreadable = true;
  }

  const isEnabled = (id: string) => {
    const definition = modules.get(id);
    return definition !== undefined && (definition.required === true || (overrides.get(id) ?? definition.defaultEnabled));
  };
  const makeSnapshot = (): FlintModuleSnapshot<T> => Object.freeze(Array.from(modules.values(), definition =>
    Object.freeze({ definition, enabled: isEnabled(definition.id) })));
  let snapshot: FlintModuleSnapshot<T> = [];
  const publish = () => {
    snapshot = makeSnapshot();
    listeners.forEach(listener => listener());
  };
  const add = (definition: T) => {
    if (!isFlintModuleId(definition.id) || modules.has(definition.id)) {
      throw new Error(`Invalid or duplicate module ID: ${definition.id}`);
    }
    const registered = Object.freeze({ ...definition });
    modules.set(registered.id, registered);
    return registered;
  };
  initial.forEach(add);
  snapshot = makeSnapshot();

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    isEnabled,
    register(definition: T) {
      const registered = add(definition);
      publish();
      return () => {
        if (modules.get(registered.id) !== registered || registered.required) return;
        modules.delete(registered.id);
        publish();
      };
    },
    setEnabled(id: string, enabled: boolean): 'protected' | 'unknown' | 'storage-error' | 'ok' {
      const definition = modules.get(id);
      if (!definition) return 'unknown';
      if (definition.required && !enabled) return 'protected';
      if (isEnabled(id) === enabled) return 'ok';
      if (unreadable || !storage) return 'storage-error';
      const next = new Map(overrides);
      if (enabled === definition.defaultEnabled) next.delete(id);
      else next.set(id, enabled);
      try { storage.setItem(MODULE_PREFERENCES_KEY, JSON.stringify(Object.fromEntries(next))); }
      catch { return 'storage-error'; }
      overrides = next;
      publish();
      return 'ok';
    },
  };
}

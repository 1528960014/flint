/**
 * Pure chunk-graph analysis for the production renderer build.
 *
 * Rollup emits one static-import graph for the entry; a cycle inside it means some chunk is
 * evaluated before the chunks it needs, which in a CJS-interop bundle shows up as
 * `Cannot set properties of undefined (setting 'exports')` before React mounts.
 * These helpers are shared by the build guard (vite.config.ts) and its regression test, so the
 * check that fails a build is the same check the suite asserts on.
 */

export interface ChunkGraphNode {
  readonly fileName: string;
  readonly isEntry: boolean;
  /** Static imports as Rollup reports them (`chunk.imports`), never `dynamicImports`. */
  readonly imports: readonly string[];
  readonly dynamicImports: readonly string[];
  /** Rollup module id -> rendered length, as reported by `generateBundle`. */
  readonly modules: Readonly<Record<string, number>>;
}

export interface StaticCycle {
  /** Every chunk in the strongly connected component, sorted. */
  readonly chunks: readonly string[];
  /** A concrete walk that closes the cycle, e.g. entry -> vendor -> entry. */
  readonly path: readonly string[];
}

/**
 * Tarjan. Components come out in reverse topological order of the edge direction: if there is an
 * edge A -> B between two components, B is emitted before A. Every component is sorted.
 */
export function stronglyConnectedComponents(
  nodes: readonly string[],
  edgesOf: (node: string) => readonly string[],
): string[][] {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];
  let counter = 0;

  const strongConnect = (node: string): void => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of edgesOf(node)) {
      if (!index.has(next)) {
        strongConnect(next);
        low.set(node, Math.min(low.get(node) ?? 0, low.get(next) ?? 0));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node) ?? 0, index.get(next) ?? 0));
      }
    }
    if (low.get(node) === index.get(node)) {
      const component: string[] = [];
      let member = '';
      do {
        member = stack.pop() ?? '';
        onStack.delete(member);
        if (member) component.push(member);
      } while (member !== node);
      components.push(component.sort());
    }
  };

  for (const node of [...nodes].sort()) {
    if (!index.has(node)) strongConnect(node);
  }
  return components;
}

function adjacency(nodes: readonly ChunkGraphNode[]): Map<string, string[]> {
  const known = new Set(nodes.map(node => node.fileName));
  const graph = new Map<string, string[]>();
  for (const node of nodes) {
    graph.set(
      node.fileName,
      // A chunk that lists itself is not a cycle: Vite records the entry file in `imports` when a
      // dynamic import resolved back to it.
      node.imports.filter(target => target !== node.fileName && known.has(target)),
    );
  }
  return graph;
}

function cyclePath(
  start: string,
  members: ReadonlySet<string>,
  graph: Map<string, string[]>,
): string[] {
  const seen = new Set<string>();
  const walk = (current: string, trail: string[]): string[] | undefined => {
    for (const next of [...(graph.get(current) ?? [])].sort()) {
      if (!members.has(next)) continue;
      const route = [...trail, next];
      if (next === start) return route;
      if (seen.has(next)) continue;
      seen.add(next);
      const found = walk(next, route);
      if (found) return found;
    }
    return undefined;
  };
  return walk(start, [start]) ?? [start, start];
}

/**
 * Static-import cycles between emitted chunks. Dynamic imports are ignored: `entry -> scene` is a
 * dynamic edge and `scene -> entry` a static one, which is the normal Vite layout.
 */
export function findStaticCycles(nodes: readonly ChunkGraphNode[]): StaticCycle[] {
  const graph = adjacency(nodes);
  const fileNames = [...graph.keys()].sort();
  const cycles: StaticCycle[] = [];
  for (const component of stronglyConnectedComponents(fileNames, node => graph.get(node) ?? [])) {
    const first = component[0] ?? '';
    const selfImport = component.length === 1 && (graph.get(first) ?? []).includes(first);
    if (component.length < 2 && !selfImport) continue;
    cycles.push({
      chunks: component,
      path: cyclePath(first, new Set(component), graph),
    });
  }
  return cycles.sort((left, right) => (left.path.join('>') < right.path.join('>') ? -1 : 1));
}

export interface HeavyStaticEntryConflict {
  readonly entry: string;
  readonly path: readonly string[];
  readonly chunk: string;
  readonly module: string;
}

/**
 * A chunk name is not a lazy boundary: a barrel or shared helper can still pull an engine into
 * the entry. Walk only static imports from the entries, never dynamicImports.
 */
export function findHeavyStaticEntryDependencies(
  nodes: readonly ChunkGraphNode[],
  heavyChunkOfModule: (moduleId: string) => string | undefined,
): HeavyStaticEntryConflict[] {
  const byName = new Map(nodes.map(node => [node.fileName, node]));
  const conflicts: HeavyStaticEntryConflict[] = [];
  for (const entry of nodes.filter(node => node.isEntry)) {
    const visited = new Set<string>();
    const walk = (fileName: string, chain: string[]): void => {
      if (visited.has(fileName)) return;
      visited.add(fileName);
      const node = byName.get(fileName);
      if (!node) return;
      const route = [...chain, fileName];
      const heavy = Object.keys(node.modules)
        .sort()
        .find(moduleId => heavyChunkOfModule(moduleId) !== undefined);
      if (heavy) {
        conflicts.push({
          entry: entry.fileName,
          path: route,
          chunk: heavyChunkOfModule(heavy) ?? '',
          module: heavy,
        });
        return;
      }
      for (const dependency of node.imports) walk(dependency, route);
    };
    walk(entry.fileName, []);
  }
  return conflicts;
}

export function formatStaticCycles(cycles: readonly StaticCycle[]): string {
  return cycles.map(cycle => cycle.path.join(' -> ')).join('\n');
}

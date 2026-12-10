import { connector, inlet, outlet, type Point, type positionGraph } from './canvasGeometry';
import type { DagEdgeLayout, DagNodeLayout } from './types';

type Graph = ReturnType<typeof positionGraph>;
interface Incident { edge: DagEdgeLayout; path: SVGPathElement }

/** React owns committed positions. Only the active node's translation and
 * incident SVG paths are leased during drag/settle. Rebase before paint if a
 * host update commits a new layout mid-gesture. Never walk the DAG per move. */
export class DagProjection {
  private cards = new Map<string, HTMLElement>();
  private nodes = new Map<string, DagNodeLayout>();
  private incident = new Map<string, Incident[]>();
  private actor: { id: string; point: Point } | null = null;
  sync(world: HTMLElement, graph: Graph) {
    this.cards = new Map(Array.from(world.querySelectorAll<HTMLElement>('[data-card]'), el => [el.dataset.card!, el]));
    this.nodes = new Map(graph.nodes.map(n => [n.id, n]));
    const paths = new Map(Array.from(world.querySelectorAll<SVGPathElement>('[data-edge]'), el => [el.dataset.edge, el]));
    this.incident.clear();
    for (const edge of graph.edges) {
      const path = paths.get(edge.id);
      if (!path) continue;
      for (const id of [edge.fromId, edge.toId]) {
        const refs = this.incident.get(id) ?? [];
        refs.push({ edge, path }); this.incident.set(id, refs);
      }
    }
    if (this.actor) this.draw(this.actor.id, this.actor.point);
  }
  position(id: string) { return this.actor?.id === id ? this.actor.point : this.nodes.get(id); }
  element(id: string) { return this.cards.get(id); }
  draw(id: string, point: Point) {
    const node = this.nodes.get(id), card = this.cards.get(id);
    if (!node || !card) { this.actor = null; return; }
    this.actor = { id, point };
    const dx = point.x - node.x, dy = point.y - node.y;
    card.style.transform = dx || dy ? `translate(${dx}px, ${dy}px)` : '';
    const placed = { ...node, ...point };
    for (const { edge, path } of this.incident.get(id) ?? []) {
      const from = edge.fromId === id ? placed : this.nodes.get(edge.fromId)!;
      const to = edge.toId === id ? placed : this.nodes.get(edge.toId)!;
      path.setAttribute('d', connector(outlet(from), inlet(to)).pathD);
    }
  }
  clear() {
    if (this.actor) {
      const id = this.actor.id, node = this.nodes.get(id);
      if (node) this.draw(id, node);
      this.actor = null;
    }
  }
}

/**
 * Architecture / hierarchy parser for chat-inline Bento card presentation.
 *
 * Supports:
 * 1. Auto-detecting clean hierarchical trees, fan-out architectures, multi-subgraph
 *    overviews, and mindmaps written in Mermaid (`flowchart` / `graph` / `mindmap`).
 * 2. Native lightweight indented architecture fences (`arch` / `flint-arch`),
 *    which can be parsed incrementally even while streaming.
 */

export interface ArchitectureItem {
  id: string;
  label: string;
  subtitle?: string;
  edgeLabel?: string;
  children?: ArchitectureItem[];
}

export interface ArchitectureGroup {
  id: string;
  title: string;
  subtitle?: string;
  edgeLabel?: string;
  items: ArchitectureItem[];
  totalItemCount: number;
}

export interface ArchitectureBentoModel {
  kind: 'tree' | 'subgraph' | 'mindmap' | 'arch';
  title: string;
  subtitle?: string;
  groups: ArchitectureGroup[];
  totalGroups: number;
  totalItems: number;
}

interface ParsedNode {
  id: string;
  label: string;
  subtitle?: string;
  isDecision: boolean;
  order: number;
  subgraphId?: string;
}

interface ParsedEdge {
  from: string;
  to: string;
  label?: string;
}

interface ParsedSubgraph {
  id: string;
  title: string;
  subtitle?: string;
  parentId?: string;
  nodeIds: string[];
  order: number;
}

const DECISION_EDGE_LABEL_RE = /^(?:yes|no|true|false|ok|fail|failed|error|success|pass|reject|cancel|valid|invalid|是|否|通过|失败|成功|满足|不满足|异常|正常|取消|重试)$/i;

const MERMAID_HEADER_RE = /^(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b/i;
const MERMAID_MINDMAP_HEADER_RE = /^mindmap\b/i;

const IGNORED_STATEMENT_RE = /^(?:classDef|class|style|linkStyle|click|direction|accTitle|accDescr)\b/i;

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function stripWrappingQuotes(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2) {
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
      (trimmed.startsWith('`') && trimmed.endsWith('`'))
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

function splitLabelAndSubtitle(raw: string): { label: string; subtitle?: string } {
  const unwrapped = stripWrappingQuotes(raw);
  const normalizedBreaks = unwrapped
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/\\n/g, '\n');

  const lines = normalizedBreaks
    .split('\n')
    .map(line =>
      decodeHtmlEntities(
        line
          .replace(/<\/?(?:b|strong|i|em|small|span|code|sub|sup|p|div)[^>]*>/gi, '')
          .replace(/\*\*(.+?)\*\*/g, '$1')
          .trim(),
      ),
    )
    .filter(Boolean);

  if (lines.length === 0) {
    return { label: '' };
  }

  if (lines.length === 1) {
    const single = lines[0];
    // Support explicit "Title | Subtitle" separator commonly used in arch specs
    const pipeIdx = single.indexOf(' | ');
    if (pipeIdx > 0 && pipeIdx < single.length - 3) {
      return {
        label: single.slice(0, pipeIdx).trim(),
        subtitle: single.slice(pipeIdx + 3).trim() || undefined,
      };
    }
    return { label: single };
  }

  return {
    label: lines[0],
    subtitle: lines.slice(1).join(' · '),
  };
}

function countItemsRecursive(items: ArchitectureItem[]): number {
  let count = 0;
  for (const item of items) {
    count += 1;
    if (item.children && item.children.length > 0) {
      count += countItemsRecursive(item.children);
    }
  }
  return count;
}

function cleanMermaidLines(source: string): string[] {
  // Strip %%{init: ...}%% directives (possibly multiline)
  const withoutDirectives = source.replace(/%%\{[\s\S]*?\}%%/g, '');
  const rawLines = withoutDirectives.split(/\r?\n/);
  const result: string[] = [];

  for (const rawLine of rawLines) {
    // Strip comments outside quotes
    let inDouble = false;
    let inSingle = false;
    let cutIndex = rawLine.length;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '%' && rawLine[i + 1] === '%' && !inDouble && !inSingle) {
        cutIndex = i;
        break;
      }
    }
    const cleaned = rawLine.slice(0, cutIndex).trim();
    if (!cleaned) continue;

    // Split top-level semicolons outside quotes/brackets
    let segmentStart = 0;
    let dQuote = false;
    let sQuote = false;
    let depth = 0;
    for (let i = 0; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (ch === '"' && !sQuote) dQuote = !dQuote;
      else if (ch === "'" && !dQuote) sQuote = !sQuote;
      else if (!dQuote && !sQuote) {
        if (ch === '[' || ch === '(' || ch === '{') depth++;
        else if (ch === ']' || ch === ')' || ch === '}') depth = Math.max(0, depth - 1);
        else if (ch === ';' && depth === 0) {
          const part = cleaned.slice(segmentStart, i).trim();
          if (part) result.push(part);
          segmentStart = i + 1;
        }
      }
    }
    const tail = cleaned.slice(segmentStart).trim();
    if (tail) result.push(tail);
  }

  return result;
}

/**
 * Parse a single Mermaid node expression such as:
 * - `A`
 * - `A[Label]`
 * - `A["Label (extra)"]`
 * - `A(Rounded)`
 * - `A([Stadium])`
 * - `A[(Database)]`
 * - `A((Circle))`
 * - `A{Decision}`
 * - `A{{Hexagon}}`
 * - `A>Flag]`
 * - `A:::someClass`
 */
function parseNodeToken(rawToken: string): {
  id: string;
  label?: string;
  subtitle?: string;
  isDecision: boolean;
} | null {
  // Strip trailing :::className shorthand
  const token = rawToken.trim().replace(/:::[A-Za-z0-9_-]+$/g, '').trim();
  if (!token) return null;

  const idMatch = token.match(/^([A-Za-z0-9_\-\u4e00-\u9fff]+)(.*)$/);
  if (!idMatch) return null;

  const id = idMatch[1];
  const rest = idMatch[2].trim();

  if (!rest) {
    return { id, isDecision: false };
  }

  const shapes: Array<{ open: string; close: string; decision?: boolean }> = [
    { open: '(((', close: ')))' },
    { open: '((', close: '))' },
    { open: '([', close: '])' },
    { open: '[(', close: ')]' },
    { open: '[[', close: ']]' },
    { open: '{{', close: '}}' },
    { open: '[/', close: '/]' },
    { open: '[\\', close: '\\]' },
    { open: '[/', close: '\\]' },
    { open: '[\\', close: '/]' },
    { open: '[', close: ']' },
    { open: '(', close: ')' },
    { open: '{', close: '}', decision: true },
    { open: '>', close: ']' },
  ];

  for (const shape of shapes) {
    if (rest.startsWith(shape.open) && rest.endsWith(shape.close)) {
      const inner = rest.slice(shape.open.length, rest.length - shape.close.length);
      const { label, subtitle } = splitLabelAndSubtitle(inner);
      return {
        id,
        label: label || id,
        subtitle,
        isDecision: Boolean(shape.decision),
      };
    }
  }

  return null;
}

/**
 * Split a flowchart statement on edge connectors while respecting quoted strings
 * and node label brackets. Returns alternating node groups and edge labels.
 */
interface StatementChain {
  segments: string[];
  edgeLabels: Array<string | undefined>;
}

function splitEdgeChain(line: string): StatementChain | null {
  const segments: string[] = [];
  const edgeLabels: Array<string | undefined> = [];

  let i = 0;
  let segStart = 0;
  let inDouble = false;
  let inSingle = false;
  let bracketDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  const atTopLevel = () => !inDouble && !inSingle && bracketDepth === 0 && parenDepth === 0 && braceDepth === 0;

  while (i < line.length) {
    const ch = line[i];

    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      i++;
      continue;
    }

    if (!inDouble && !inSingle) {
      if (ch === '[') { bracketDepth++; i++; continue; }
      if (ch === ']') { bracketDepth = Math.max(0, bracketDepth - 1); i++; continue; }
      if (ch === '(') { parenDepth++; i++; continue; }
      if (ch === ')') { parenDepth = Math.max(0, parenDepth - 1); i++; continue; }
      if (ch === '{') { braceDepth++; i++; continue; }
      if (ch === '}') { braceDepth = Math.max(0, braceDepth - 1); i++; continue; }
    }

    if (atTopLevel()) {
      const slice = line.slice(i);

      // Pattern 1: labeled edge `-- label -->` / `-. label .->` / `== label ==>` / `-- label ---`
      const inlineLabelMatch = slice.match(
        /^(?:--\s+([^->=]+?)\s+(?:--+>|---+)|-\.\s+([^.]+?)\s+\.-+>|==\s+([^=]+?)\s+==+>)/,
      );
      if (inlineLabelMatch) {
        const before = line.slice(segStart, i).trim();
        if (before) {
          segments.push(before);
          const rawEdgeLabel = (inlineLabelMatch[1] ?? inlineLabelMatch[2] ?? inlineLabelMatch[3] ?? '').trim();
          edgeLabels.push(rawEdgeLabel ? stripWrappingQuotes(rawEdgeLabel) : undefined);
          i += inlineLabelMatch[0].length;
          segStart = i;
          continue;
        }
      }

      // Pattern 2: standard edge with optional |label|, e.g. `-->|yes|`, `--->`, `-.->`, `==>`, `---`, `o--o`, `<-->`
      const arrowMatch = slice.match(
        /^(?:<--+>|<==+>|<\.-+\.>|o--+o|x--+x|--+[>ox]|-\.+->|==+>|---+)(?:\s*\|([^|]*)\|)?/,
      );
      if (arrowMatch) {
        const before = line.slice(segStart, i).trim();
        if (before) {
          segments.push(before);
          const rawPipeLabel = arrowMatch[1]?.trim();
          edgeLabels.push(rawPipeLabel ? stripWrappingQuotes(rawPipeLabel) : undefined);
          i += arrowMatch[0].length;
          segStart = i;
          continue;
        }
      }
    }

    i++;
  }

  if (edgeLabels.length === 0) {
    return null;
  }

  const tail = line.slice(segStart).trim();
  if (!tail) return null;
  segments.push(tail);

  return { segments, edgeLabels };
}

/** Split `A[One] & B[Two]` at top-level `&` separators. */
function splitAmpersandGroup(segment: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let inDouble = false;
  let inSingle = false;
  let depth = 0;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (!inDouble && !inSingle) {
      if (ch === '[' || ch === '(' || ch === '{') depth++;
      else if (ch === ']' || ch === ')' || ch === '}') depth = Math.max(0, depth - 1);
      else if (ch === '&' && depth === 0) {
        const part = segment.slice(start, i).trim();
        if (part) parts.push(part);
        start = i + 1;
      }
    }
  }
  const tail = segment.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseSubgraphHeader(line: string, autoIndex: number): { id: string; title: string; subtitle?: string } | null {
  const rest = line.replace(/^subgraph\b/i, '').trim();
  if (!rest) {
    return { id: `__sg_${autoIndex}`, title: `Group ${autoIndex + 1}` };
  }

  // Pattern: `subgraph sgId [Title]` or `subgraph sgId["Title"]`
  const idWithBracket = rest.match(/^([A-Za-z0-9_\-\u4e00-\u9fff]+)\s*\[([\s\S]+)\]$/);
  if (idWithBracket) {
    const { label, subtitle } = splitLabelAndSubtitle(idWithBracket[2]);
    return {
      id: idWithBracket[1],
      title: label || idWithBracket[1],
      subtitle,
    };
  }

  // Pattern: `subgraph "Title"` or `subgraph Title`
  const { label, subtitle } = splitLabelAndSubtitle(rest);
  const id = /^[A-Za-z0-9_-]+$/.test(rest) ? rest : `__sg_${autoIndex}`;
  return {
    id,
    title: label || id,
    subtitle,
  };
}

function detectCycle(nodeIds: string[], adj: Map<string, string[]>): boolean {
  const color = new Map<string, 0 | 1 | 2>();
  for (const id of nodeIds) color.set(id, 0);

  const visit = (id: string): boolean => {
    color.set(id, 1);
    for (const next of adj.get(id) ?? []) {
      const state = color.get(next) ?? 0;
      if (state === 1) return true;
      if (state === 0 && visit(next)) return true;
    }
    color.set(id, 2);
    return false;
  };

  for (const id of nodeIds) {
    if (color.get(id) === 0 && visit(id)) return true;
  }
  return false;
}

function parseMermaidMindmap(source: string): ArchitectureBentoModel | null {
  const rawLines = source.split(/\r?\n/);
  const contentLines: Array<{ indent: number; text: string }> = [];

  let seenHeader = false;
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('%%')) continue;
    if (!seenHeader) {
      if (!MERMAID_MINDMAP_HEADER_RE.test(trimmed)) return null;
      seenHeader = true;
      continue;
    }
    // Skip icon / class helper lines in mindmap
    if (/^::icon\(/i.test(trimmed) || /^:::/i.test(trimmed)) continue;

    const expanded = rawLine.replace(/\t/g, '  ');
    const indent = expanded.length - expanded.trimStart().length;
    contentLines.push({ indent, text: trimmed });
  }

  if (contentLines.length < 5) return null;

  interface MindNode {
    id: string;
    label: string;
    subtitle?: string;
    indent: number;
    children: MindNode[];
  }

  const parseMindLabel = (text: string): { label: string; subtitle?: string } => {
    // Strip mindmap node shape wrappers such as `root((Title))`, `((Title))`, `[Title]`, `(Title)`, `))Title((`
    const withoutId = text.replace(/^[A-Za-z0-9_-]+(?=[([{\s])/, '').trim() || text;
    const wrappers: Array<[string, string]> = [
      ['(((', ')))'],
      ['((', '))'],
      ['))', '(('],
      ['([', '])'],
      ['{{', '}}'],
      ['[', ']'],
      ['(', ')'],
    ];
    for (const [open, close] of wrappers) {
      if (withoutId.startsWith(open) && withoutId.endsWith(close) && withoutId.length > open.length + close.length) {
        return splitLabelAndSubtitle(withoutId.slice(open.length, -close.length));
      }
    }
    return splitLabelAndSubtitle(withoutId);
  };

  const stack: MindNode[] = [];
  const roots: MindNode[] = [];
  let seq = 0;

  for (const entry of contentLines) {
    const { label, subtitle } = parseMindLabel(entry.text);
    if (!label) continue;
    const node: MindNode = {
      id: `mm_${seq++}`,
      label,
      subtitle,
      indent: entry.indent,
      children: [],
    };
    while (stack.length > 0 && stack[stack.length - 1].indent >= entry.indent) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].children.push(node);
    }
    stack.push(node);
  }

  if (roots.length !== 1) return null;
  const root = roots[0];
  if (root.children.length < 2) return null;

  const toItem = (node: MindNode, depth: number): ArchitectureItem => {
    const item: ArchitectureItem = {
      id: node.id,
      label: node.label,
      subtitle: node.subtitle,
    };
    if (node.children.length > 0 && depth < 3) {
      item.children = node.children.map(child => toItem(child, depth + 1));
    }
    return item;
  };

  const groups: ArchitectureGroup[] = root.children.map(branch => {
    const items = branch.children.map(child => toItem(child, 1));
    return {
      id: branch.id,
      title: branch.label,
      subtitle: branch.subtitle,
      items,
      totalItemCount: countItemsRecursive(items),
    };
  });

  const totalItems = groups.reduce((sum, g) => sum + g.totalItemCount, 0);
  if (totalItems < 3) return null;

  return {
    kind: 'mindmap',
    title: root.label,
    subtitle: root.subtitle,
    groups,
    totalGroups: groups.length,
    totalItems,
  };
}

function parseMermaidFlowchart(source: string): ArchitectureBentoModel | null {
  const lines = cleanMermaidLines(source);
  if (lines.length < 2) return null;
  if (!MERMAID_HEADER_RE.test(lines[0])) return null;

  const nodes = new Map<string, ParsedNode>();
  const edges: ParsedEdge[] = [];
  const subgraphs = new Map<string, ParsedSubgraph>();
  const subgraphStack: string[] = [];
  let nodeOrder = 0;
  let subgraphOrder = 0;

  const upsertNode = (
    parsed: { id: string; label?: string; subtitle?: string; isDecision: boolean },
    currentSubgraphId?: string,
  ): string => {
    const existing = nodes.get(parsed.id);
    if (existing) {
      if (parsed.label && (existing.label === existing.id || parsed.label.length > existing.label.length)) {
        existing.label = parsed.label;
      }
      if (parsed.subtitle && !existing.subtitle) {
        existing.subtitle = parsed.subtitle;
      }
      if (parsed.isDecision) {
        existing.isDecision = true;
      }
      if (currentSubgraphId && !existing.subgraphId) {
        existing.subgraphId = currentSubgraphId;
        subgraphs.get(currentSubgraphId)?.nodeIds.push(parsed.id);
      }
      return parsed.id;
    }

    const record: ParsedNode = {
      id: parsed.id,
      label: parsed.label ?? parsed.id,
      subtitle: parsed.subtitle,
      isDecision: parsed.isDecision,
      order: nodeOrder++,
      subgraphId: currentSubgraphId,
    };
    nodes.set(parsed.id, record);
    if (currentSubgraphId) {
      subgraphs.get(currentSubgraphId)?.nodeIds.push(parsed.id);
    }
    return parsed.id;
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (IGNORED_STATEMENT_RE.test(line)) continue;

    if (/^subgraph\b/i.test(line)) {
      const header = parseSubgraphHeader(line, subgraphOrder);
      if (header) {
        const parentId = subgraphStack[subgraphStack.length - 1];
        if (!subgraphs.has(header.id)) {
          subgraphs.set(header.id, {
            id: header.id,
            title: header.title,
            subtitle: header.subtitle,
            parentId,
            nodeIds: [],
            order: subgraphOrder++,
          });
        }
        subgraphStack.push(header.id);
      }
      continue;
    }

    if (/^end$/i.test(line)) {
      subgraphStack.pop();
      continue;
    }

    const currentSubgraphId = subgraphStack[subgraphStack.length - 1];
    const chain = splitEdgeChain(line);
    if (chain) {
      const segmentIds: string[][] = [];
      for (const seg of chain.segments) {
        const parts = splitAmpersandGroup(seg);
        const ids: string[] = [];
        for (const part of parts) {
          const parsed = parseNodeToken(part);
          if (!parsed) return null; // Unrecognized complex syntax -> fall back to Mermaid SVG
          // If the token references a subgraph id directly, keep its id without creating a duplicate node unless needed
          if (subgraphs.has(parsed.id) && !parsed.label) {
            ids.push(parsed.id);
          } else {
            ids.push(upsertNode(parsed, currentSubgraphId));
          }
        }
        segmentIds.push(ids);
      }

      for (let s = 0; s < segmentIds.length - 1; s++) {
        const fromIds = segmentIds[s];
        const toIds = segmentIds[s + 1];
        const edgeLabel = chain.edgeLabels[s];
        for (const from of fromIds) {
          for (const to of toIds) {
            edges.push({ from, to, label: edgeLabel });
          }
        }
      }
      continue;
    }

    // Standalone node declaration inside or outside subgraph
    const standalone = parseNodeToken(line);
    if (standalone) {
      upsertNode(standalone, currentSubgraphId);
      continue;
    }

    // Any unknown statement -> bail out conservatively to standard Mermaid rendering
    return null;
  }

  // Must have enough nodes to benefit from Bento layout (avoid hijacking tiny diagrams like A-->B)
  if (nodes.size < 6) return null;

  // Reject genuine decision/control-flow diagrams
  const decisionNodeCount = Array.from(nodes.values()).filter(n => n.isDecision).length;
  const decisionEdgeCount = edges.filter(e => e.label && DECISION_EDGE_LABEL_RE.test(e.label.trim())).length;
  if (decisionNodeCount >= 2 || (decisionNodeCount >= 1 && decisionEdgeCount >= 2)) {
    return null;
  }

  // --- Strategy 1: Clean single-root hierarchical tree (e.g. 1 -> 5 -> 24) ---
  const treeModel = tryBuildTreeModel(nodes, edges, subgraphs);
  if (treeModel) return treeModel;

  // --- Strategy 2: Multi-subgraph architectural overview ---
  const subgraphModel = tryBuildSubgraphModel(nodes, edges, subgraphs);
  if (subgraphModel) return subgraphModel;

  return null;
}

function tryBuildTreeModel(
  nodes: Map<string, ParsedNode>,
  edges: ParsedEdge[],
  subgraphs: Map<string, ParsedSubgraph>,
): ArchitectureBentoModel | null {
  if (edges.length === 0) return null;

  // Ignore edges that point to/from subgraph containers for the pure-node tree check
  const nodeEdges = edges.filter(e => nodes.has(e.from) && nodes.has(e.to));
  if (nodeEdges.length === 0) return null;

  const adj = new Map<string, Array<{ to: string; label?: string }>>();
  const inDegree = new Map<string, number>();
  const adjIdsOnly = new Map<string, string[]>();

  for (const id of nodes.keys()) {
    adj.set(id, []);
    adjIdsOnly.set(id, []);
    inDegree.set(id, 0);
  }

  const seenEdges = new Set<string>();
  for (const edge of nodeEdges) {
    if (edge.from === edge.to) return null; // self-loop
    const key = `${edge.from}->${edge.to}`;
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);

    adj.get(edge.from)!.push({ to: edge.to, label: edge.label });
    adjIdsOnly.get(edge.from)!.push(edge.to);
    inDegree.set(edge.to, (inDegree.get(edge.to) ?? 0) + 1);
  }

  // Reject cycles
  if (detectCycle(Array.from(nodes.keys()), adjIdsOnly)) return null;

  // Pure tree invariant: every node has in-degree <= 1 (no diamond merges / workflow joins)
  for (const deg of inDegree.values()) {
    if (deg > 1) return null;
  }

  // Find root(s) that actually participate in edges
  const roots = Array.from(nodes.values())
    .filter(n => (inDegree.get(n.id) ?? 0) === 0 && (adj.get(n.id)?.length ?? 0) > 0)
    .sort((a, b) => a.order - b.order);

  // Also check if there are isolated nodes without edges that don't belong to subgraphs
  const isolatedCount = Array.from(nodes.values()).filter(
    n => (inDegree.get(n.id) ?? 0) === 0 && (adj.get(n.id)?.length ?? 0) === 0,
  ).length;
  if (isolatedCount > 0 && subgraphs.size === 0) return null;

  // Compute depth of each node from roots
  const getMaxDepth = (id: string): number => {
    const children = adj.get(id) ?? [];
    if (children.length === 0) return 1;
    return 1 + Math.max(...children.map(c => getMaxDepth(c.to)));
  };

  // Case 1A: Single root -> N groups -> items (classic 1 -> 5 -> 24 architecture tree)
  if (roots.length === 1 && isolatedCount === 0) {
    const root = roots[0];
    const topBranches = adj.get(root.id) ?? [];
    const maxDepth = getMaxDepth(root.id);

    // Must fan out into at least 2 groups, depth between 3 and 5 (root -> group -> item [-> subitem])
    if (topBranches.length < 2 || maxDepth < 3 || maxDepth > 5) {
      return null;
    }

    // Reject linear pipelines that happen to have a single tiny branch
    const branchesWithChildren = topBranches.filter(b => (adj.get(b.to)?.length ?? 0) > 0).length;
    if (branchesWithChildren < 2) {
      return null;
    }

    const buildItem = (nodeId: string, edgeLabel: string | undefined, depth: number): ArchitectureItem => {
      const node = nodes.get(nodeId)!;
      const childrenEdges = adj.get(nodeId) ?? [];
      const item: ArchitectureItem = {
        id: node.id,
        label: node.label,
        subtitle: node.subtitle,
        edgeLabel,
      };
      if (childrenEdges.length > 0 && depth < 3) {
        item.children = childrenEdges.map(c => buildItem(c.to, c.label, depth + 1));
      }
      return item;
    };

    const groups: ArchitectureGroup[] = topBranches.map(branchEdge => {
      const groupNode = nodes.get(branchEdge.to)!;
      const childEdges = adj.get(groupNode.id) ?? [];
      const items = childEdges.map(c => buildItem(c.to, c.label, 1));
      return {
        id: groupNode.id,
        title: groupNode.label,
        subtitle: groupNode.subtitle,
        edgeLabel: branchEdge.label,
        items,
        totalItemCount: countItemsRecursive(items),
      };
    });

    const totalItems = groups.reduce((sum, g) => sum + g.totalItemCount, 0);
    if (totalItems < 4) return null;

    return {
      kind: 'tree',
      title: root.label,
      subtitle: root.subtitle,
      groups,
      totalGroups: groups.length,
      totalItems,
    };
  }

  // Case 1B: Forest of >= 2 independent trees (each root is a group -> items)
  if (roots.length >= 2 && isolatedCount === 0) {
    const maxDepth = Math.max(...roots.map(r => getMaxDepth(r.id)));
    if (maxDepth < 2 || maxDepth > 4) return null;

    const groupsWithChildren = roots.filter(r => (adj.get(r.id)?.length ?? 0) >= 2).length;
    if (groupsWithChildren < 2) return null;

    const buildItem = (nodeId: string, edgeLabel: string | undefined, depth: number): ArchitectureItem => {
      const node = nodes.get(nodeId)!;
      const childrenEdges = adj.get(nodeId) ?? [];
      const item: ArchitectureItem = {
        id: node.id,
        label: node.label,
        subtitle: node.subtitle,
        edgeLabel,
      };
      if (childrenEdges.length > 0 && depth < 2) {
        item.children = childrenEdges.map(c => buildItem(c.to, c.label, depth + 1));
      }
      return item;
    };

    const groups: ArchitectureGroup[] = roots.map(root => {
      const items = (adj.get(root.id) ?? []).map(c => buildItem(c.to, c.label, 1));
      return {
        id: root.id,
        title: root.label,
        subtitle: root.subtitle,
        items,
        totalItemCount: countItemsRecursive(items),
      };
    });

    const totalItems = groups.reduce((sum, g) => sum + g.totalItemCount, 0);
    if (totalItems < 4) return null;

    return {
      kind: 'tree',
      title: '',
      groups,
      totalGroups: groups.length,
      totalItems,
    };
  }

  return null;
}

function tryBuildSubgraphModel(
  nodes: Map<string, ParsedNode>,
  edges: ParsedEdge[],
  subgraphs: Map<string, ParsedSubgraph>,
): ArchitectureBentoModel | null {
  // Only consider leaf / top-level non-empty subgraphs
  const topSubgraphs = Array.from(subgraphs.values())
    .filter(sg => !sg.parentId && sg.nodeIds.length > 0)
    .sort((a, b) => a.order - b.order);

  if (topSubgraphs.length < 2) return null;

  // Determine if there is an external root node outside subgraphs that fans out to subgraphs
  const outsideNodes = Array.from(nodes.values()).filter(n => !n.subgraphId);
  if (outsideNodes.length > 1) return null;

  const rootNode = outsideNodes[0];

  // Reject if there are dense cross-subgraph edges between nodes of DIFFERENT subgraphs
  // (that means it's an inter-service dataflow diagram where arrows carry crucial meaning)
  let crossGroupNodeEdges = 0;
  for (const edge of edges) {
    const fromNode = nodes.get(edge.from);
    const toNode = nodes.get(edge.to);
    if (fromNode && toNode && fromNode.subgraphId && toNode.subgraphId && fromNode.subgraphId !== toNode.subgraphId) {
      crossGroupNodeEdges++;
    }
  }
  if (crossGroupNodeEdges > 0) return null;

  // Build hierarchical items within each subgraph (preserving intra-subgraph parent -> child edges if tree-like)
  const groups: ArchitectureGroup[] = topSubgraphs.map(sg => {
    const sgNodeSet = new Set(sg.nodeIds);
    const intraEdges = edges.filter(e => sgNodeSet.has(e.from) && sgNodeSet.has(e.to));
    const childMap = new Map<string, Array<{ to: string; label?: string }>>();
    const inDeg = new Map<string, number>();

    for (const id of sg.nodeIds) {
      childMap.set(id, []);
      inDeg.set(id, 0);
    }
    let isIntraTree = true;
    for (const e of intraEdges) {
      if (e.from === e.to) {
        isIntraTree = false;
        break;
      }
      childMap.get(e.from)!.push({ to: e.to, label: e.label });
      inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
      if ((inDeg.get(e.to) ?? 0) > 1) isIntraTree = false;
    }

    let items: ArchitectureItem[];
    if (isIntraTree && intraEdges.length > 0) {
      const sgRoots = sg.nodeIds.filter(id => (inDeg.get(id) ?? 0) === 0);
      const visited = new Set<string>();
      const build = (id: string, edgeLabel?: string, depth = 1): ArchitectureItem => {
        visited.add(id);
        const node = nodes.get(id)!;
        const kids = (childMap.get(id) ?? []).filter(c => !visited.has(c.to));
        const item: ArchitectureItem = {
          id: node.id,
          label: node.label,
          subtitle: node.subtitle,
          edgeLabel,
        };
        if (kids.length > 0 && depth < 3) {
          item.children = kids.map(c => build(c.to, c.label, depth + 1));
        }
        return item;
      };
      items = sgRoots.map(id => build(id));
      for (const id of sg.nodeIds) {
        if (!visited.has(id)) {
          const node = nodes.get(id)!;
          items.push({ id: node.id, label: node.label, subtitle: node.subtitle });
        }
      }
    } else {
      items = sg.nodeIds.map(id => {
        const node = nodes.get(id)!;
        return { id: node.id, label: node.label, subtitle: node.subtitle };
      });
    }

    return {
      id: sg.id,
      title: sg.title,
      subtitle: sg.subtitle,
      items,
      totalItemCount: countItemsRecursive(items),
    };
  });

  const totalItems = groups.reduce((sum, g) => sum + g.totalItemCount, 0);
  if (totalItems < 4) return null;

  return {
    kind: 'subgraph',
    title: rootNode?.label ?? '',
    subtitle: rootNode?.subtitle,
    groups,
    totalGroups: groups.length,
    totalItems,
  };
}

/**
 * Attempt to parse a Mermaid source string into an inline Bento architecture model.
 * Returns `null` for genuine flowcharts, sequence/state/ER/class diagrams, cyclic graphs,
 * or small graphs so they continue using standard Mermaid SVG rendering.
 */
export function parseMermaidAsBento(source: string): ArchitectureBentoModel | null {
  const trimmed = source.trim();
  if (!trimmed) return null;

  const firstMeaningfulLine = trimmed
    .replace(/%%\{[\s\S]*?\}%%/g, '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(l => l.length > 0 && !l.startsWith('%%'));

  if (!firstMeaningfulLine) return null;

  if (MERMAID_MINDMAP_HEADER_RE.test(firstMeaningfulLine)) {
    return parseMermaidMindmap(trimmed);
  }

  if (MERMAID_HEADER_RE.test(firstMeaningfulLine)) {
    return parseMermaidFlowchart(trimmed);
  }

  return null;
}

/**
 * Parse a lightweight native `arch` / `flint-arch` fenced block into an ArchitectureBentoModel.
 *
 * Example syntax:
 * ```arch
 * 设置中心 | 5 大类 · 24 项
 *   外观与主题
 *     棱镜光学主题 | Obsidian / Pearl
 *     字号与密度
 *   模型与推理
 *     默认模型
 *     上下文窗口
 * ```
 *
 * Supports incremental parsing during streaming.
 */
export function parseArchSpec(source: string): ArchitectureBentoModel | null {
  const rawLines = source.split(/\r?\n/);
  interface IndentEntry {
    indent: number;
    label: string;
    subtitle?: string;
    children: IndentEntry[];
    id: string;
  }

  const stack: IndentEntry[] = [];
  const roots: IndentEntry[] = [];
  let seq = 0;

  for (const rawLine of rawLines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#') || rawLine.trim().startsWith('//')) {
      continue;
    }
    const expanded = rawLine.replace(/\t/g, '  ');
    const indent = expanded.length - expanded.trimStart().length;
    const text = expanded.trim().replace(/^[-*•]\s+/, '');
    if (!text) continue;

    const { label, subtitle } = splitLabelAndSubtitle(text);
    if (!label) continue;

    const entry: IndentEntry = {
      id: `arch_${seq++}`,
      indent,
      label,
      subtitle,
      children: [],
    };

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(entry);
    } else {
      stack[stack.length - 1].children.push(entry);
    }
    stack.push(entry);
  }

  if (roots.length === 0) return null;

  const toItem = (entry: IndentEntry, depth: number): ArchitectureItem => {
    const item: ArchitectureItem = {
      id: entry.id,
      label: entry.label,
      subtitle: entry.subtitle,
    };
    if (entry.children.length > 0 && depth < 3) {
      item.children = entry.children.map(c => toItem(c, depth + 1));
    }
    return item;
  };

  // Single root with >= 1 child -> root is title, children are groups
  let title = '';
  let subtitle: string | undefined;
  let groupEntries: IndentEntry[];

  if (roots.length === 1 && roots[0].children.length > 0) {
    title = roots[0].label;
    subtitle = roots[0].subtitle;
    groupEntries = roots[0].children;
  } else {
    groupEntries = roots;
  }

  const groups: ArchitectureGroup[] = groupEntries.map(entry => {
    const items = entry.children.map(c => toItem(c, 1));
    return {
      id: entry.id,
      title: entry.label,
      subtitle: entry.subtitle,
      items,
      totalItemCount: countItemsRecursive(items),
    };
  });

  const totalItems = groups.reduce((sum, g) => sum + g.totalItemCount, 0);
  return {
    kind: 'arch',
    title,
    subtitle,
    groups,
    totalGroups: groups.length,
    totalItems,
  };
}

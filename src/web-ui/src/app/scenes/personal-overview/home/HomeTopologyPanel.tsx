import { useI18n } from '@/infrastructure/i18n/hooks/useI18n';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { SceneGraphCharacter } from '@/shared/character-engine';
import { useCharacterPacks } from '@/infrastructure/config/services/CharacterPackService';
import { parseAssistantAvatarValue } from '@/app/components/AssistantAvatar/assistantAvatarSelection';
import { firstAvatarGrapheme } from '@/app/components/AssistantAvatar/assistantAvatarValue';
import {
  channelColorVar,
  channelCssRgb,
  channelRgb,
  formatUsd,
  splitToken,
} from './homeFormat';
import type {
  HomeAgentNode,
  HomeSelection,
  HomeTelemetrySnapshot,
  HomeTooltipState,
  HomeTopologyEdge,
} from './homeTelemetryTypes';

interface Particle {
  t: number;
  speed: number;
  tail: number;
  radius: number;
}

interface EdgeGeom {
  edge: HomeTopologyEdge;
  x1: number;
  y1: number;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  x2: number;
  y2: number;
  tubeW: number;
  glowW: number;
  d: string;
  colorCss: string;
  rgb: { r: number; g: number; b: number };
  isMajor: boolean;
  ratio: number;
  particles: Particle[];
  curGain: number;
}

interface PortAnchor {
  id: string;
  x: number;
  cy: number;
  color: string;
  dim: boolean;
  kind: 'agent' | 'channel';
}

function cubicPt(g: EdgeGeom, t: number): { x: number; y: number } {
  const u = 1 - t;
  const tt = t * t;
  const uu = u * u;
  const uuu = uu * u;
  const ttt = tt * t;
  return {
    x: uuu * g.x1 + 3 * uu * t * g.cx1 + 3 * u * tt * g.cx2 + ttt * g.x2,
    y: uuu * g.y1 + 3 * uu * t * g.cy1 + 3 * u * tt * g.cy2 + ttt * g.y2,
  };
}

function buildParticlesForEdge(ratio: number, isMajor: boolean, idx: number): Particle[] {
  const count = isMajor ? (ratio > 0.72 ? 4 : 3) : (ratio > 0.42 ? 2 : 1);
  const list: Particle[] = [];
  for (let i = 0; i < count; i += 1) {
    const seed = ((idx * 37 + i * 53) % 100) / 100;
    list.push({
      t: (i / count + seed * 0.22) % 1,
      speed: (0.145 + ratio * 0.115) * (0.88 + seed * 0.26),
      tail: 0.095 + ratio * 0.075 + seed * 0.025,
      radius: 1.5 + ratio * 1.45,
    });
  }
  return list;
}

function computePipeOpacity(
  edge: HomeTopologyEdge,
  selection: HomeSelection,
  hoverEdgeKey: string | null,
  hoverNode: HomeSelection,
  themeMode: 'dark' | 'light',
): { glow: number; tube: number; core: number; particleGain: number } {
  let hl: boolean | null = null;
  if (hoverEdgeKey) {
    hl = edge.key === hoverEdgeKey;
  } else if (hoverNode) {
    hl = hoverNode.type === 'agent'
      ? edge.agentId === hoverNode.id
      : edge.channelId === hoverNode.id;
  } else if (selection) {
    hl = selection.type === 'agent'
      ? edge.agentId === selection.id
      : edge.channelId === selection.id;
  }

  const isMajor = edge.shareOfAgent >= 0.28;
  const isLight = themeMode === 'light';

  if (hl === true) {
    return {
      glow: isLight ? 0.24 : 0.34,
      tube: isLight ? 0.56 : 0.50,
      core: isLight ? 0.55 : 0.46,
      particleGain: 1.25,
    };
  }
  if (hl === false) {
    return {
      glow: 0,
      tube: isLight ? 0.06 : 0.05,
      core: 0,
      particleGain: 0.04,
    };
  }
  return {
    glow: isMajor ? (isLight ? 0.10 : 0.16) : 0,
    tube: isMajor ? (isLight ? 0.34 : 0.30) : (isLight ? 0.13 : 0.11),
    core: isMajor ? (isLight ? 0.34 : 0.26) : (isLight ? 0.09 : 0.08),
    particleGain: isMajor ? 0.92 : 0.28,
  };
}

const MiniDioramaPedestal: React.FC<{
  motif: HomeAgentNode['motif'];
  accent: string;
  uid: string;
}> = ({ motif, accent, uid }) => (
  <svg className="flint-home__diorama-plinth" viewBox="0 0 120 100" aria-hidden="true">
    <defs>
      <linearGradient id={`${uid}_s`} x1="0%" y1="0%" x2="100%" y2="0%">
        <stop offset="0%" stopColor="var(--flint-home-diorama-side)" />
        <stop offset="50%" stopColor="var(--flint-home-diorama-side-hi)" />
        <stop offset="100%" stopColor="var(--flint-home-diorama-side)" />
      </linearGradient>
      <radialGradient id={`${uid}_t`} cx="50%" cy="35%" r="65%">
        <stop offset="0%" stopColor="var(--flint-home-diorama-top-hi)" />
        <stop offset="100%" stopColor="var(--flint-home-diorama-top)" />
      </radialGradient>
    </defs>
    <ellipse cx="60" cy="89" rx="50" ry="9.5" fill="var(--flint-home-diorama-shadow)" opacity="0.62" />
    <path
      d="M14 76 L14 84 A46 10.5 0 0 0 106 84 L106 76 Z"
      fill={`url(#${uid}_s)`}
      stroke="var(--flint-home-diorama-stroke)"
      strokeWidth="1"
    />
    <ellipse
      cx="60"
      cy="76"
      rx="46"
      ry="10.5"
      fill={`url(#${uid}_t)`}
      stroke="var(--flint-home-diorama-stroke)"
      strokeWidth="1"
    />
    <ellipse cx="60" cy="76" rx="44" ry="9.2" fill={accent} opacity="0.13" />
    {motif === 'chief' && (
      <ellipse
        cx="60"
        cy="76"
        rx="41"
        ry="8.5"
        fill="none"
        stroke={accent}
        strokeWidth="1.1"
        strokeDasharray="3 3"
        opacity="0.65"
      />
    )}
    {motif === 'researcher' && (
      <>
        <ellipse cx="60" cy="76" rx="40" ry="8" fill="none" stroke={accent} strokeWidth="1" opacity="0.55" />
        <polygon points="16,76 23,74.4 21.5,76 23,77.6" fill={accent} opacity="0.88" />
        <polygon points="104,76 97,74.4 98.5,76 97,77.6" fill={accent} opacity="0.88" />
      </>
    )}
    {motif === 'coder' && (
      <ellipse
        cx="60"
        cy="76"
        rx="38"
        ry="7.8"
        fill="none"
        stroke={accent}
        strokeWidth="1.1"
        strokeDasharray="10 5"
        opacity="0.62"
      />
    )}
    {motif === 'astral' && (
      <ellipse cx="60" cy="76" rx="39" ry="8" fill="none" stroke={accent} strokeWidth="1" opacity="0.45" />
    )}
    <path
      d="M20 80.8 A46 10.5 0 0 0 100 80.8"
      fill="none"
      stroke={accent}
      strokeWidth="1.6"
      strokeLinecap="round"
      opacity="0.68"
    />
    <ellipse
      className="flint-home__diorama-shadow"
      cx="60"
      cy="75.5"
      rx="22"
      ry="4.8"
      fill="var(--flint-home-diorama-shadow)"
      opacity="0.56"
    />
  </svg>
);

const AgentDioramaActor: React.FC<{
  agent: HomeAgentNode;
  assistantPackId: string;
  animate: boolean;
}> = ({ agent, assistantPackId, animate }) => {
  const emoji = firstAvatarGrapheme(agent.avatarEmoji ?? '');
  const trimmedPreset = agent.avatarPresetId?.trim() ?? '';
  const selection = parseAssistantAvatarValue(trimmedPreset, agent.stableKey, assistantPackId);

  if (selection.customImage) {
    return (
      <img
        className="flint-home__diorama-photo"
        src={selection.customImage}
        alt=""
        decoding="async"
        draggable={false}
      />
    );
  }
  if (!trimmedPreset && emoji) {
    return <span className="flint-home__diorama-emoji">{emoji}</span>;
  }
  return (
    <SceneGraphCharacter
      className="flint-home__diorama-char"
      packId={selection.packId}
      characterIndex={selection.characterIndex}
      state={agent.status === 'online' ? 'edit' : 'idle'}
      animate={animate}
      framing="tight"
      fps={20}
      aria-hidden
    />
  );
};

export interface HomeTopologyPanelProps {
  snapshot: HomeTelemetrySnapshot;
  selection: HomeSelection;
  themeMode: 'dark' | 'light';
  isActive: boolean;
  onSelectNode: (type: 'agent' | 'channel', id: string) => void;
  onClearSelection: () => void;
  onTooltipChange: (next: HomeTooltipState | null) => void;
}

const EMPTY_EDGES: readonly HomeTopologyEdge[] = [];

// Keep the animated DOM/canvas budget independent of ledger cardinality.
function useNodePage<T>(rows: T[], size: number) {
  const [requested, setRequested] = useState(0);
  const pages = Math.max(1, Math.ceil(rows.length / size));
  const page = Math.min(requested, pages - 1);
  const items = useMemo(() => rows.slice(page * size, (page + 1) * size), [rows, size, page]);
  return { items, pages, page, next: () => setRequested((page + 1) % pages) };
}

export const HomeTopologyPanel: React.FC<HomeTopologyPanelProps> = ({
  snapshot,
  selection,
  themeMode,
  isActive,
  onSelectNode,
  onClearSelection,
  onTooltipChange,
}) => {
  const { t } = useI18n('scenes/personal-overview');
  const { assistantPackId } = useCharacterPacks();
  const baseUid = useId().replace(/:/g, '');
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const agentBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const channelBtnRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const [hoverNode, setHoverNode] = useState<HomeSelection>(null);
  const [hoverEdgeKey, setHoverEdgeKey] = useState<string | null>(null);
  const [stageBox, setStageBox] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [geoms, setGeoms] = useState<EdgeGeom[]>([]);
  const [ports, setPorts] = useState<PortAnchor[]>([]);
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined');
  const stageVisible = isActive && inView;
  const agentPage = useNodePage(snapshot.agents, 6);
  const channelPage = useNodePage(snapshot.channels, 5);
  const visibleAgents = agentPage.items;
  const visibleChannels = channelPage.items;
  const edges = useMemo(() => {
    const agents = new Set(visibleAgents.map(a => a.id));
    const channels = new Set(visibleChannels.map(c => c.id));
    const visible = snapshot.edges.filter(e => agents.has(e.agentId) && channels.has(e.channelId));
    return visible.length ? visible : EMPTY_EDGES;
  }, [visibleAgents, visibleChannels, snapshot.edges]);
  const hasNodes = snapshot.agents.length > 0 || snapshot.channels.length > 0;

  const geomsRef = useRef<EdgeGeom[]>([]);
  const selectionRef = useRef<HomeSelection>(selection);
  const hoverNodeRef = useRef<HomeSelection>(hoverNode);
  const hoverEdgeKeyRef = useRef<string | null>(hoverEdgeKey);
  const themeModeRef = useRef<'dark' | 'light'>(themeMode);

  selectionRef.current = selection;
  hoverNodeRef.current = hoverNode;
  hoverEdgeKeyRef.current = hoverEdgeKey;
  themeModeRef.current = themeMode;

  const { relatedAgents, relatedChannels } = useMemo(() => {
    const rAgents = new Set<string>();
    const rChannels = new Set<string>();
    if (selection) {
      for (const e of snapshot.edges) {
        if (
          (selection.type === 'agent' && e.agentId === selection.id)
          || (selection.type === 'channel' && e.channelId === selection.id)
        ) {
          rAgents.add(e.agentId);
          rChannels.add(e.channelId);
        }
      }
      if (selection.type === 'agent') rAgents.add(selection.id);
      if (selection.type === 'channel') rChannels.add(selection.id);
    }
    return { relatedAgents: rAgents, relatedChannels: rChannels };
  }, [selection, snapshot.edges]);

  const computeGeometry = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const sRect = stage.getBoundingClientRect();
    if (sRect.width <= 0 || sRect.height <= 0) return;

    setStageBox({ w: sRect.width, h: sRect.height });

    const canvas = canvasRef.current;
    if (canvas) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const nextW = Math.round(sRect.width * dpr);
      const nextH = Math.round(sRect.height * dpr);
      if (canvas.width !== nextW || canvas.height !== nextH) {
        canvas.width = nextW;
        canvas.height = nextH;
      }
    }

    const agentAnchors = new Map<string, { x: number; cy: number; h: number }>();
    const channelAnchors = new Map<string, { x: number; cy: number; h: number }>();

    for (const [id, el] of agentBtnRefs.current.entries()) {
      if (!el.isConnected) continue;
      const r = el.getBoundingClientRect();
      agentAnchors.set(id, {
        x: r.right - sRect.left,
        cy: r.top - sRect.top + r.height / 2,
        h: r.height,
      });
    }
    for (const [id, el] of channelBtnRefs.current.entries()) {
      if (!el.isConnected) continue;
      const r = el.getBoundingClientRect();
      channelAnchors.set(id, {
        x: r.left - sRect.left,
        cy: r.top - sRect.top + r.height / 2,
        h: r.height,
      });
    }

    const byA = new Map<string, HomeTopologyEdge[]>();
    const byC = new Map<string, HomeTopologyEdge[]>();
    let maxEdge = 1;
    for (const edge of edges) {
      if (edge.tokens > maxEdge) maxEdge = edge.tokens;
      const listA = byA.get(edge.agentId) ?? [];
      listA.push(edge);
      byA.set(edge.agentId, listA);
      const listC = byC.get(edge.channelId) ?? [];
      listC.push(edge);
      byC.set(edge.channelId, listC);
    }

    for (const list of byA.values()) {
      list.sort((a, b) => (channelAnchors.get(a.channelId)?.cy ?? 0) - (channelAnchors.get(b.channelId)?.cy ?? 0));
    }
    for (const list of byC.values()) {
      list.sort((a, b) => (agentAnchors.get(a.agentId)?.cy ?? 0) - (agentAnchors.get(b.agentId)?.cy ?? 0));
    }

    const offsetY = (list: HomeTopologyEdge[] | undefined, edge: HomeTopologyEdge, anchorH: number): number => {
      if (!list || list.length <= 1) return 0;
      const idx = list.indexOf(edge);
      const span = Math.min(anchorH * 0.42, (list.length - 1) * 7.5);
      return -span / 2 + (idx / (list.length - 1)) * span;
    };

    const prevMap = new Map<string, EdgeGeom>();
    for (const prev of geomsRef.current) {
      prevMap.set(prev.edge.key, prev);
    }

    const ordered = edges.slice().sort((a, b) => a.tokens - b.tokens);
    const nextGeoms: EdgeGeom[] = [];

    ordered.forEach((edge, idx) => {
      const aPos = agentAnchors.get(edge.agentId);
      const cPos = channelAnchors.get(edge.channelId);
      if (!aPos || !cPos) return;

      const x1 = aPos.x + 2;
      const y1 = aPos.cy + offsetY(byA.get(edge.agentId), edge, aPos.h);
      const x2 = cPos.x - 2;
      const y2 = cPos.cy + offsetY(byC.get(edge.channelId), edge, cPos.h);
      const dx = (x2 - x1) * 0.48;
      const cx1 = x1 + dx;
      const cy1 = y1;
      const cx2 = x2 - dx;
      const cy2 = y2;

      const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      const ratio = Math.sqrt(edge.tokens / maxEdge);
      const tubeW = Math.max(2.4, 2.0 + ratio * 9.8);
      const glowW = tubeW + 7.5;
      const isMajor = edge.shareOfAgent >= 0.28;
      const rgb = channelRgb(edge.series, themeMode);
      const colorCss = channelCssRgb(edge.series, themeMode);
      const ops = computePipeOpacity(edge, selection, null, null, themeMode);
      const prev = prevMap.get(edge.key);

      nextGeoms.push({
        edge,
        x1, y1, cx1, cy1, cx2, cy2, x2, y2,
        tubeW,
        glowW,
        d,
        colorCss,
        rgb,
        isMajor,
        ratio,
        particles: prev ? prev.particles : buildParticlesForEdge(ratio, isMajor, idx),
        curGain: prev ? prev.curGain : ops.particleGain,
      });
    });

    const nextPorts: PortAnchor[] = [];
    for (const ag of visibleAgents) {
      const pos = agentAnchors.get(ag.id);
      if (!pos) continue;
      nextPorts.push({
        id: `a:${ag.id}`,
        x: pos.x + 1,
        cy: pos.cy,
        color: ag.accent,
        dim: Boolean(selection && !relatedAgents.has(ag.id)),
        kind: 'agent',
      });
    }
    for (const ch of visibleChannels) {
      const pos = channelAnchors.get(ch.id);
      if (!pos) continue;
      nextPorts.push({
        id: `c:${ch.id}`,
        x: pos.x - 1,
        cy: pos.cy,
        color: channelCssRgb(ch.series, themeMode),
        dim: Boolean(selection && !relatedChannels.has(ch.id)),
        kind: 'channel',
      });
    }

    geomsRef.current = nextGeoms;
    setGeoms(nextGeoms);
    setPorts(nextPorts);
  }, [relatedAgents, relatedChannels, selection, visibleAgents, visibleChannels, edges, themeMode]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      const latest = entries[entries.length - 1];
      if (latest) setInView(latest.isIntersecting);
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!stageVisible) return;
    if (!hasNodes) {
      if (geomsRef.current.length) {
        geomsRef.current = [];
        setGeoms(geomsRef.current);
      }
      setPorts(current => current.length ? [] : current);
      return;
    }
    // With no edges, only static node ports need a layout on change/resize.
    // Do not wake the frame loop to position them.
    const rafId = edges.length ? window.requestAnimationFrame(computeGeometry) : null;
    if (rafId === null) computeGeometry();
    const stage = stageRef.current;
    let observer: ResizeObserver | null = null;
    if (stage && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        computeGeometry();
      });
      observer.observe(stage);
    }
    window.addEventListener('resize', computeGeometry);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      observer?.disconnect();
      window.removeEventListener('resize', computeGeometry);
    };
  }, [computeGeometry, edges.length, hasNodes, stageVisible]);

  // Empty is a transition, not an animation: clear stale pixels once, even
  // when focus, visibility or telemetry changes again while there are no edges.
  const hasDrawableEdges = edges.length > 0 && geoms.length > 0;
  const playback = !hasDrawableEdges ? 'empty' : stageVisible ? 'playing' : 'paused';
  useEffect(() => {
    if (playback === 'paused') return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const reducedMotion = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (playback === 'empty' || reducedMotion) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }

    let rafId: number | null = null;
    let lastTs = 0;
    let lastDrawTs = 0;
    let windowFocused = typeof document === 'undefined' || typeof document.hasFocus !== 'function'
      ? true
      : document.hasFocus();
    const MIN_FRAME_INTERVAL_MS = 33;

    const pauseLoop = () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
    };

    const tick = (ts: number) => {
      rafId = null;
      if (document.hidden || !windowFocused) {
        lastTs = 0;
        return;
      }
      rafId = window.requestAnimationFrame(tick);
      if (lastDrawTs > 0 && ts - lastDrawTs < MIN_FRAME_INTERVAL_MS) {
        return;
      }
      lastDrawTs = ts;
      const dt = lastTs ? Math.min(0.05, (ts - lastTs) / 1000) : 0.033;
      lastTs = ts;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = canvas.width / dpr;
      const h = canvas.height / dpr;
      if (w <= 0 || h <= 0) return;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const mode = themeModeRef.current;
      const isLight = mode === 'light';
      ctx.globalCompositeOperation = isLight ? 'source-over' : 'lighter';

      const activeList = geomsRef.current;
      for (let i = 0; i < activeList.length; i += 1) {
        const g = activeList[i];
        const ops = computePipeOpacity(
          g.edge,
          selectionRef.current,
          hoverEdgeKeyRef.current,
          hoverNodeRef.current,
          mode,
        );
        g.curGain += (ops.particleGain - g.curGain) * 0.14;
        const speedBoost = ops.particleGain > 1.05 ? 1.38 : (ops.particleGain < 0.1 ? 0.45 : 1.0);
        const { r, g: gg, b } = g.rgb;

        for (let p = 0; p < g.particles.length; p += 1) {
          const pt = g.particles[p];
          pt.t += pt.speed * speedBoost * dt;
          if (pt.t > 1 + pt.tail) {
            pt.t -= 1 + pt.tail;
          }
          if (g.curGain < 0.03) continue;

          const headT = pt.t;
          let headEdgeFade = 1;
          if (headT < 0.08) headEdgeFade = Math.max(0, headT / 0.08);
          else if (headT > 0.96) headEdgeFade = Math.max(0, 1 - (headT - 0.96) / 0.06);

          const tStart = Math.max(0, headT - pt.tail);
          const tEnd = Math.min(1, headT);
          if (tEnd > tStart + 0.004) {
            const pStart = cubicPt(g, tStart);
            const pEnd = cubicPt(g, tEnd);
            const tailAlpha = Math.min(1, (isLight ? 0.78 : 0.85) * g.curGain * headEdgeFade);
            if (tailAlpha > 0.01) {
              const tGrad = ctx.createLinearGradient(pStart.x, pStart.y, pEnd.x, pEnd.y);
              tGrad.addColorStop(0, `rgba(${r},${gg},${b},0)`);
              tGrad.addColorStop(0.55, `rgba(${r},${gg},${b},${(tailAlpha * 0.42).toFixed(3)})`);
              tGrad.addColorStop(1, `rgba(${r},${gg},${b},${tailAlpha.toFixed(3)})`);

              ctx.beginPath();
              ctx.moveTo(pStart.x, pStart.y);
              for (let s = 1; s <= 16; s += 1) {
                const cur = cubicPt(g, tStart + (tEnd - tStart) * (s / 16));
                ctx.lineTo(cur.x, cur.y);
              }
              ctx.strokeStyle = tGrad;
              ctx.lineWidth = Math.max(1.2, pt.radius * 1.15);
              ctx.lineCap = 'round';
              ctx.lineJoin = 'round';
              ctx.stroke();

              // Luminous inner filament
              const cStartT = tStart + (tEnd - tStart) * 0.42;
              const cStart = cubicPt(g, cStartT);
              const cGrad = ctx.createLinearGradient(cStart.x, cStart.y, pEnd.x, pEnd.y);
              const cRgb = isLight ? '255,255,255' : '236,245,255';
              cGrad.addColorStop(0, `rgba(${cRgb},0)`);
              cGrad.addColorStop(1, `rgba(${cRgb},${Math.min(0.88, tailAlpha * 0.82).toFixed(3)})`);

              ctx.beginPath();
              ctx.moveTo(cStart.x, cStart.y);
              for (let s2 = 1; s2 <= 10; s2 += 1) {
                const cur2 = cubicPt(g, cStartT + (tEnd - cStartT) * (s2 / 10));
                ctx.lineTo(cur2.x, cur2.y);
              }
              ctx.strokeStyle = cGrad;
              ctx.lineWidth = Math.max(0.65, pt.radius * 0.45);
              ctx.lineCap = 'round';
              ctx.lineJoin = 'round';
              ctx.stroke();
            }
          }

          // Droplet head with radial halo
          if (headT >= 0 && headT <= 1 && headEdgeFade > 0.02) {
            const hp = cubicPt(g, headT);
            const haloR = pt.radius * (isLight ? 3.2 : 4.2);
            const hAlpha = Math.min(1, headEdgeFade * g.curGain);
            const grad = ctx.createRadialGradient(hp.x, hp.y, 0, hp.x, hp.y, haloR);
            grad.addColorStop(
              0,
              isLight
                ? `rgba(255,255,255,${(0.92 * hAlpha).toFixed(3)})`
                : `rgba(244,248,255,${(0.95 * hAlpha).toFixed(3)})`,
            );
            grad.addColorStop(0.32, `rgba(${r},${gg},${b},${((isLight ? 0.72 : 0.82) * hAlpha).toFixed(3)})`);
            grad.addColorStop(1, `rgba(${r},${gg},${b},0)`);
            ctx.fillStyle = grad;
            ctx.beginPath();
            ctx.arc(hp.x, hp.y, haloR, 0, Math.PI * 2);
            ctx.fill();
          }

          // Port arrival absorption shimmer
          if (headT > 0.93 && headT < 1.07 && g.curGain > 0.35) {
            const pulsePhase = 1 - Math.abs(headT - 1.0) / 0.07;
            if (pulsePhase > 0) {
              const pr = 4 + (1 - pulsePhase) * 7;
              const pAlpha = pulsePhase * (isLight ? 0.42 : 0.55) * Math.min(1, g.curGain);
              const pGrad = ctx.createRadialGradient(g.x2, g.y2, 0, g.x2, g.y2, pr);
              pGrad.addColorStop(0, `rgba(${r},${gg},${b},${pAlpha.toFixed(3)})`);
              pGrad.addColorStop(1, `rgba(${r},${gg},${b},0)`);
              ctx.fillStyle = pGrad;
              ctx.beginPath();
              ctx.arc(g.x2, g.y2, pr, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
      }

      ctx.restore();
    };

    const syncPlayback = () => {
      if (document.hidden || !windowFocused) {
        pauseLoop();
      } else if (rafId === null) {
        lastTs = 0;
        lastDrawTs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };
    const onBlur = () => {
      windowFocused = false;
      syncPlayback();
    };
    const onFocus = () => {
      windowFocused = true;
      syncPlayback();
    };
    document.addEventListener('visibilitychange', syncPlayback);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    syncPlayback();
    return () => {
      pauseLoop();
      document.removeEventListener('visibilitychange', syncPlayback);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [playback]);

  const maxChannelTokens = useMemo(() => {
    let m = 1;
    for (const ch of snapshot.channels) {
      if (ch.focusTokens > m) m = ch.focusTokens;
    }
    return m;
  }, [snapshot.channels]);

  const showEdgeTooltip = (edge: HomeTopologyEdge, clientX: number, clientY: number) => {
    onTooltipChange({
      visible: true,
      x: clientX,
      y: clientY,
      title: `${edge.agentName} → ${edge.channelName}`,
      dotColor: channelCssRgb(edge.series, themeMode),
      rows: [
        {
          label: 'Token 流量',
          value: `${splitToken(edge.tokens).text} (${Math.round(edge.shareOfAgent * 100)}%)`,
          mono: true,
        },
        { label: '主力模型', value: edge.primaryModel },
        { label: '估算费用', value: edge.priced ? formatUsd(edge.costUSD) : t('usage.unpriced'), mono: true },
      ],
    });
  };

  const hasSelection = Boolean(selection);
  const coreStroke = themeMode === 'light' ? 'rgb(255, 255, 255)' : 'rgb(220, 232, 255)';

  return (
    <section
      className="flint-home__panel flint-home__topology-panel"
      aria-label="助理手办展台与渠道算力星图"
      data-openbitfun-scene="personal-overview"
      data-openbitfun-part="agents"
      data-testid="flint-home-topology"
    >
      <div className="flint-home__topo-head">
        <span className="flint-home__topo-col-title">助理展台</span>
        {agentPage.pages > 1 && <button type="button" className="flint-home__reset-link-btn"
          aria-label={t('usage.nextAssistants')} onClick={agentPage.next}>{agentPage.page + 1}/{agentPage.pages} ›</button>}
        <div className="flint-home__topo-head-right">
          {channelPage.pages > 1 && <button type="button" className="flint-home__reset-link-btn"
            aria-label={t('usage.nextChannels')} onClick={channelPage.next}>{channelPage.page + 1}/{channelPage.pages} ›</button>}
          {hasSelection ? (
            <button
              type="button"
              className="flint-home__reset-link-btn"
              data-testid="flint-home-topo-reset"
              onClick={onClearSelection}
            >
              返回全部
            </button>
          ) : (
            <span className="flint-home__topo-col-title">算力渠道</span>
          )}
        </div>
      </div>

      <div className="flint-home__topo-stage" ref={stageRef}>
        {/* Left Column: Real Assistant Figurine Pedestals */}
        <div className="flint-home__topo-col">
          {snapshot.agents.length > 0 ? (
            visibleAgents.map((ag, idx) => {
              const isSelected = selection?.type === 'agent' && selection.id === ag.id;
              const isDim = Boolean(hasSelection && !relatedAgents.has(ag.id));
              return (
                <button
                  key={ag.id}
                  ref={(el) => {
                    if (el) agentBtnRefs.current.set(ag.id, el);
                    else agentBtnRefs.current.delete(ag.id);
                  }}
                  type="button"
                  className={[
                    'flint-home__topo-node',
                    'flint-home__topo-node--agent',
                    ag.status === 'online' ? 'is-online' : '',
                    isSelected ? 'is-selected' : '',
                    isDim ? 'is-dim' : '',
                  ].filter(Boolean).join(' ')}
                  style={{ '--flint-home-char-accent': ag.accent } as React.CSSProperties}
                  data-testid={`flint-home-agent-${ag.id}`}
                  aria-pressed={isSelected}
                  onMouseEnter={() => { if (!hasSelection) setHoverNode({ type: 'agent', id: ag.id }); }}
                  onMouseLeave={() => { setHoverNode((prev) => (prev?.type === 'agent' && prev.id === ag.id ? null : prev)); }}
                  onClick={() => onSelectNode('agent', ag.id)}
                >
                  <div className="flint-home__agent-showcase">
                    <div className="flint-home__mini-diorama">
                      <div className="flint-home__diorama-spot" />
                      <MiniDioramaPedestal motif={ag.motif} accent={ag.accent} uid={`${baseUid}_pl_${idx}`} />
                      <div className="flint-home__diorama-actor">
                        <AgentDioramaActor
                          agent={ag}
                          assistantPackId={assistantPackId}
                          animate={playback === 'playing' && (ag.status === 'online' || isSelected)}
                        />
                      </div>
                      <span
                        className="flint-home__diorama-led"
                        style={{ animationDelay: `-${(idx * 0.45).toFixed(2)}s` }}
                      />
                    </div>
                    <div className="flint-home__agent-info">
                      <div className="flint-home__agent-info-top">
                        <span className="flint-home__node-name">{ag.name}</span>
                        <span className="flint-home__node-val flint-home__num">
                          {ag.attributionAvailable === false || snapshot.loading || snapshot.errorStatus ? '—' : splitToken(ag.focusTokens ?? ag.tokens).text}
                        </span>
                      </div>
                      <div className="flint-home__node-sub flint-home__num">
                        {ag.sessions ?? '—'} 次会话 · {ag.engineLabel}
                      </div>
                    </div>
                  </div>
                </button>
              );
            })
          ) : (
            <div className="flint-home__topo-empty">暂未配置助理工作区</div>
          )}
        </div>

        <div aria-hidden="true" />

        {/* Right Column: Real Compute Channels */}
        <div className="flint-home__topo-col flint-home__topo-col--right">
          {snapshot.channels.length > 0 ? (
            visibleChannels.map((ch) => {
              const isSelected = selection?.type === 'channel' && selection.id === ch.id;
              const isDim = Boolean(hasSelection && !relatedChannels.has(ch.id));
              const barW = ch.focusTokens > 0 ? (ch.focusTokens / maxChannelTokens) * 100 : 0;
              return (
                <button
                  key={ch.id}
                  ref={(el) => {
                    if (el) channelBtnRefs.current.set(ch.id, el);
                    else channelBtnRefs.current.delete(ch.id);
                  }}
                  type="button"
                  className={[
                    'flint-home__topo-node',
                    'flint-home__topo-node--channel',
                    isSelected ? 'is-selected' : '',
                    isDim ? 'is-dim' : '',
                  ].filter(Boolean).join(' ')}
                  style={{ '--flint-home-node-color': channelColorVar(ch.series) } as React.CSSProperties}
                  data-testid={`flint-home-channel-${ch.id}`}
                  aria-pressed={isSelected}
                  onMouseEnter={() => { if (!hasSelection) setHoverNode({ type: 'channel', id: ch.id }); }}
                  onMouseLeave={() => { setHoverNode((prev) => (prev?.type === 'channel' && prev.id === ch.id ? null : prev)); }}
                  onClick={() => onSelectNode('channel', ch.id)}
                >
                  <div className="flint-home__node-top">
                    <span className="flint-home__node-identity">
                      <span className="flint-home__channel-dot" />
                      <span className="flint-home__node-name">{ch.name}</span>
                    </span>
                    <span className="flint-home__node-val flint-home__num">
                      {snapshot.loading || snapshot.errorStatus ? '—' : splitToken(ch.focusTokens).text}
                    </span>
                  </div>
                  <div className="flint-home__node-sub">{ch.protocol}</div>
                  <div className="flint-home__channel-bar">
                    <span style={{ width: `${barW}%` }} />
                  </div>
                </button>
              );
            })
          ) : (
            <div className="flint-home__topo-empty">
              {snapshot.loading ? '正在同步算力渠道…' : '暂无算力渠道记录'}
            </div>
          )}
        </div>

        {/* SVG Three-Layer Optical Fiber Conduits & Port Sockets */}
        <svg
          className="flint-home__topo-svg"
          viewBox={stageBox.w > 0 && stageBox.h > 0 ? `0 0 ${stageBox.w} ${stageBox.h}` : undefined}
          aria-hidden="true"
        >
          <defs>
            <filter id={`${baseUid}_blur`} x="-15%" y="-30%" width="130%" height="160%">
              <feGaussianBlur stdDeviation="4.5" />
            </filter>
            {geoms.map((g, idx) => (
              <linearGradient
                key={`grad-${g.edge.key}`}
                id={`${baseUid}_fg_${idx}`}
                gradientUnits="userSpaceOnUse"
                x1={g.x1}
                y1={g.y1}
                x2={g.x2}
                y2={g.y2}
              >
                <stop offset="0%" stopColor={g.colorCss} stopOpacity="0.28" />
                <stop offset="42%" stopColor={g.colorCss} stopOpacity="0.82" />
                <stop offset="100%" stopColor={g.colorCss} stopOpacity="1" />
              </linearGradient>
            ))}
          </defs>

          {geoms.map((g, idx) => {
            const ops = computePipeOpacity(g.edge, selection, hoverEdgeKey, hoverNode, themeMode);
            return (
              <g
                key={g.edge.key}
                className="flint-home__flow-group"
                onMouseEnter={(ev) => {
                  setHoverEdgeKey(g.edge.key);
                  showEdgeTooltip(g.edge, ev.clientX, ev.clientY);
                }}
                onMouseMove={(ev) => showEdgeTooltip(g.edge, ev.clientX, ev.clientY)}
                onMouseLeave={() => {
                  setHoverEdgeKey(null);
                  onTooltipChange(null);
                }}
                onClick={() => onSelectNode('channel', g.edge.channelId)}
              >
                <path
                  className="flint-home__flow-glow"
                  d={g.d}
                  stroke={g.colorCss}
                  strokeWidth={g.glowW}
                  strokeOpacity={ops.glow}
                  filter={`url(#${baseUid}_blur)`}
                />
                <path
                  className="flint-home__flow-tube"
                  d={g.d}
                  stroke={`url(#${baseUid}_fg_${idx})`}
                  strokeWidth={g.tubeW}
                  strokeOpacity={ops.tube}
                />
                <path
                  className="flint-home__flow-core"
                  d={g.d}
                  stroke={coreStroke}
                  strokeWidth={1}
                  strokeOpacity={ops.core}
                />
                <path className="flint-home__flow-hit" d={g.d} />
              </g>
            );
          })}

          <g className="flint-home__topo-ports">
            {ports.map((p) => (
              <React.Fragment key={p.id}>
                <circle
                  className="flint-home__port-halo"
                  cx={p.x}
                  cy={p.cy}
                  r={p.kind === 'channel' ? 6 : 5.5}
                  fill={p.color}
                  opacity={p.dim ? 0.04 : (themeMode === 'light' ? 0.20 : 0.24)}
                />
                <circle
                  className="flint-home__port-dot"
                  cx={p.x}
                  cy={p.cy}
                  r={p.kind === 'channel' ? 2.8 : 2.6}
                  fill={p.color}
                  opacity={p.dim ? 0.16 : 0.92}
                />
              </React.Fragment>
            ))}
          </g>
        </svg>

        {/* 60fps Live Comet Particle Canvas */}
        <canvas ref={canvasRef} className="flint-home__topo-canvas" aria-hidden="true" />
      </div>
    </section>
  );
};

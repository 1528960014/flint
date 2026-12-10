import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import {
  canvasGrid, fitCanvasView, HOME_CAMERA, viewportToWorld, zoomCanvasAt,
  type CanvasCamera, type CanvasGraphLayout,
} from './superAgentMissionCanvasLayout';

export function isCanvasChrome(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest(
    '.sa2-mc-hud, .sa2-mc-inspector, .sa2-mc-quick-pick, .sa2-scope-menu, .sa2-mc-tpl-card, '
    + 'form, input, select, textarea, [contenteditable]:not([contenteditable="false"]), [role="dialog"]',
  ));
}

/** Input reads the latest camera synchronously. A single RAF paints the world, grid
 * and readout together; moving the camera never reconciles the graph or inspector. */
export function useMissionCanvasCamera(
  graphRef: RefObject<CanvasGraphLayout>,
  scopeId: string | undefined,
  rightExpanded: boolean,
) {
  const cameraRef = useRef(HOME_CAMERA);
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const percentRef = useRef<HTMLButtonElement>(null);
  const frame = useRef<number | null>(null);
  const spaceHeld = useRef(false);

  const paint = useCallback(() => {
    frame.current = null;
    const camera = cameraRef.current;
    if (stageRef.current) {
      // A normal 2D transform lets Chromium re-rasterize text at the new scale.
      stageRef.current.style.transform = `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`;
    }
    const viewport = viewportRef.current;
    if (viewport) {
      const grid = canvasGrid(camera);
      viewport.style.backgroundSize = `${grid.size}px ${grid.size}px`;
      viewport.style.backgroundPosition = `${grid.x}px ${grid.y}px`;
    }
    if (percentRef.current) {
      const percent = Math.round(camera.zoom * 100);
      const label = percent ? `${percent}%` : '<1%';
      if (percentRef.current.textContent !== label) percentRef.current.textContent = label;
    }
  }, []);

  const moveCamera = useCallback((next: CanvasCamera) => {
    cameraRef.current = next;
    if (frame.current === null) frame.current = window.requestAnimationFrame(paint);
  }, [paint]);

  const handleFitView = useCallback(() => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect || !graphRef.current) return;
    const { nodes, groups, edges } = graphRef.current;
    const boxes = [...nodes, ...groups].map(({ x, y, width, height }) => ({ x, y, width, height }));
    // Backward connectors can bow beyond both endpoint cards. getBBox uses the
    // SVG's local (world) coordinates, independent of the current camera.
    const svg = stageRef.current?.querySelector<SVGSVGElement>('.sa2-mc-edges');
    if (rect.width > 0 && rect.height > 0 && edges.length && svg?.getBBox) boxes.push(svg.getBBox());
    moveCamera(fitCanvasView(boxes, rect.width, rect.height));
  }, [graphRef, moveCamera]);

  useLayoutEffect(() => {
    handleFitView();
    return () => {
      if (frame.current !== null) window.cancelAnimationFrame(frame.current);
      frame.current = null;
    };
  }, [handleFitView, scopeId, rightExpanded]);

  const zoomAtCenter = useCallback((action: 'in' | 'out' | 'reset') => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return;
    const c = cameraRef.current;
    const zoom = action === 'reset' ? 1 : c.zoom + (action === 'in' ? 0.1 : -0.1);
    moveCamera(zoomCanvasAt(c, { x: rect.width / 2, y: rect.height / 2 }, zoom));
  }, [moveCamera]);

  const clientToStage = useCallback((clientX: number, clientY: number) => {
    const rect = viewportRef.current?.getBoundingClientRect();
    if (!rect) return { stageX: 0, stageY: 0, vpX: 0, vpY: 0, inCanvas: false };
    const vpX = clientX - rect.left;
    const vpY = clientY - rect.top;
    const world = viewportToWorld(cameraRef.current, { x: vpX, y: vpY });
    return {
      stageX: world.x, stageY: world.y, vpX, vpY,
      inCanvas: vpX >= 0 && vpY >= 0 && vpX <= rect.width && vpY <= rect.height,
    };
  }, []);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const wheel = (event: WheelEvent) => {
      if (event.defaultPrevented || isCanvasChrome(event.target)) return;
      event.preventDefault();
      if (event.buttons) return;
      const c = cameraRef.current;
      const mode = event.deltaMode;
      const unit = mode === 1 ? 16 : mode === 2 ? viewport.clientHeight : 1;
      const dy = event.deltaY * unit;
      if (event.ctrlKey || event.metaKey) {
        const rect = viewport.getBoundingClientRect();
        moveCamera(zoomCanvasAt(c,
          { x: event.clientX - rect.left, y: event.clientY - rect.top },
          c.zoom * Math.exp(-dy * 0.002),
        ));
      } else {
        const dx = event.deltaX * (mode === 2 ? viewport.clientWidth : unit);
        moveCamera({ ...c, x: c.x - dx, y: c.y - dy });
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'Space' && event.key !== ' ') return;
      if (event.type === 'keyup') {
        spaceHeld.current = false;
      } else if (!event.isComposing && !isCanvasChrome(event.target)) {
        if (event.target instanceof Element && event.target.closest('button, a[href]')) return;
        const inViewport = event.target instanceof Node && viewport.contains(event.target);
        const page = event.target === document.body || event.target === document || event.target === window;
        if (!inViewport && !page) return;
        spaceHeld.current = true;
        if (inViewport || viewport.matches(':hover')) event.preventDefault();
      }
    };
    const release = () => { spaceHeld.current = false; };
    // React delegates wheel passively; only cancel the native default on the world.
    viewport.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', release);
    return () => {
      viewport.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
      window.removeEventListener('blur', release);
    };
  }, [moveCamera]);

  return {
    cameraRef, viewportRef, stageRef, percentRef, spaceHeld,
    clientToStage, moveCamera, zoomAtCenter, handleFitView,
  };
}

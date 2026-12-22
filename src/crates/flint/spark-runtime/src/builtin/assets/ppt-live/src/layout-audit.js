// Browser-side & pure geometry layout self-check (canvas_overflow + block_overlap).
// Absorbed from ref-to-pptx visual guard patterns without requiring headless Chromium.

export const DEFAULT_SLIDE_CANVAS = Object.freeze({ width: 1280, height: 720 });
export const DEFAULT_OVERFLOW_TOLERANCE_PX = 4;
export const DEFAULT_OVERLAP_RATIO_THRESHOLD = 0.15;
export const DEFAULT_MIN_OVERLAP_PX = 6;

const IGNORED_KINDS = new Set(['background', 'backdrop', 'divider', 'accent-bar']);

function isFiniteBox(box) {
  return Boolean(
    box
    && Number.isFinite(box.x)
    && Number.isFinite(box.y)
    && Number.isFinite(box.w)
    && Number.isFinite(box.h)
    && box.w > 0
    && box.h > 0,
  );
}

/**
 * Pure intersection calculation between two axis-aligned rectangles.
 * Returns null if they do not overlap.
 */
export function computeBoxOverlap(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.w, b.x + b.w);
  const bottom = Math.min(a.y + a.h, b.y + b.h);
  const width = right - left;
  const height = bottom - top;
  if (width <= 0 || height <= 0) return null;
  const area = width * height;
  const areaA = a.w * a.h;
  const areaB = b.w * b.h;
  const minArea = Math.min(areaA, areaB);
  return {
    x: left,
    y: top,
    w: width,
    h: height,
    width,
    height,
    area,
    ratioOfSmaller: minArea > 0 ? area / minArea : 0,
  };
}

/**
 * Pure geometry audit for slide content boxes in 1280x720 design coordinates.
 * Detects:
 * - `canvas_overflow`: box extends outside the slide boundary (or internal text overflows)
 * - `block_overlap`: two sibling content blocks overlap past area ratio threshold
 */
export function auditSlideGeometry(boxes, options = {}) {
  const width = options.width ?? DEFAULT_SLIDE_CANVAS.width;
  const height = options.height ?? DEFAULT_SLIDE_CANVAS.height;
  const overflowTolerancePx = options.overflowTolerancePx ?? DEFAULT_OVERFLOW_TOLERANCE_PX;
  const overlapRatioThreshold = options.overlapRatioThreshold ?? DEFAULT_OVERLAP_RATIO_THRESHOLD;
  const minOverlapPx = options.minOverlapPx ?? DEFAULT_MIN_OVERLAP_PX;

  const validBoxes = (Array.isArray(boxes) ? boxes : []).filter((item) => {
    if (!item || item.decorative || IGNORED_KINDS.has(item.kind)) return false;
    return isFiniteBox(item);
  });

  const issues = [];
  const affectedIds = new Set();

  for (const box of validBoxes) {
    const id = String(box.id || 'unknown');
    const overflowEdges = [];
    const overflowLeft = Math.max(0, -box.x);
    const overflowTop = Math.max(0, -box.y);
    const overflowRight = Math.max(0, box.x + box.w - width);
    const overflowBottom = Math.max(0, box.y + box.h - height);

    if (overflowLeft > overflowTolerancePx) overflowEdges.push(`left:${Math.round(overflowLeft)}px`);
    if (overflowTop > overflowTolerancePx) overflowEdges.push(`top:${Math.round(overflowTop)}px`);
    if (overflowRight > overflowTolerancePx) overflowEdges.push(`right:${Math.round(overflowRight)}px`);
    if (overflowBottom > overflowTolerancePx) overflowEdges.push(`bottom:${Math.round(overflowBottom)}px`);

    const contentOverflowPx = Number(box.contentOverflowPx) || 0;
    if (contentOverflowPx > overflowTolerancePx) {
      overflowEdges.push(`content:${Math.round(contentOverflowPx)}px`);
    }

    if (overflowEdges.length > 0) {
      affectedIds.add(id);
      issues.push({
        type: 'canvas_overflow',
        severity: overflowEdges.some((edge) => edge.includes('content')) || Math.max(overflowLeft, overflowTop, overflowRight, overflowBottom) > 20
          ? 'error'
          : 'warn',
        blockIds: [id],
        label: box.label || id,
        edges: overflowEdges,
        overflowPx: Math.round(Math.max(overflowLeft, overflowTop, overflowRight, overflowBottom, contentOverflowPx)),
        message: `越界 (${overflowEdges.join(', ')})`,
      });
    }
  }

  for (let i = 0; i < validBoxes.length; i += 1) {
    for (let j = i + 1; j < validBoxes.length; j += 1) {
      const a = validBoxes[i];
      const b = validBoxes[j];
      const idA = String(a.id || `box-${i}`);
      const idB = String(b.id || `box-${j}`);
      if (idA === idB) continue;
      if (a.parentId && a.parentId === idB) continue;
      if (b.parentId && b.parentId === idA) continue;
      if (a.groupId && b.groupId && a.groupId === b.groupId) continue;

      const overlap = computeBoxOverlap(a, b);
      if (!overlap) continue;
      if (overlap.width < minOverlapPx || overlap.height < minOverlapPx) continue;
      if (overlap.ratioOfSmaller < overlapRatioThreshold) continue;

      affectedIds.add(idA);
      affectedIds.add(idB);
      issues.push({
        type: 'block_overlap',
        severity: overlap.ratioOfSmaller >= 0.3 ? 'error' : 'warn',
        blockIds: [idA, idB],
        label: `${a.label || idA} × ${b.label || idB}`,
        overlapRatio: Number(overlap.ratioOfSmaller.toFixed(3)),
        overlapAreaPx: Math.round(overlap.area),
        message: `重叠 ${Math.round(overlap.ratioOfSmaller * 100)}%`,
      });
    }
  }

  const overflowCount = issues.filter((item) => item.type === 'canvas_overflow').length;
  const overlapCount = issues.filter((item) => item.type === 'block_overlap').length;

  return {
    ok: issues.length === 0,
    totalIssues: issues.length,
    overflowCount,
    overlapCount,
    affectedBlockIds: [...affectedIds],
    issues,
  };
}

/**
 * Measure rendered DOM blocks inside a slide stage element (assumed 1280x720 design space).
 */
export function auditSlideDom(stageElement, options = {}) {
  if (!stageElement || typeof stageElement.getBoundingClientRect !== 'function') {
    return auditSlideGeometry([], options);
  }
  const width = options.width ?? DEFAULT_SLIDE_CANVAS.width;
  const height = options.height ?? DEFAULT_SLIDE_CANVAS.height;
  const stageRect = stageElement.getBoundingClientRect();
  if (stageRect.width <= 0 || stageRect.height <= 0) {
    return auditSlideGeometry([], options);
  }
  const scaleX = width / stageRect.width;
  const scaleY = height / stageRect.height;

  const nodes = stageElement.querySelectorAll('[data-audit-block-id]');
  const boxes = [];
  for (const el of nodes) {
    const style = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
    if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
      continue;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    const contentOverflowPx = Math.max(
      0,
      (el.scrollHeight || 0) - (el.clientHeight || 0),
      (el.scrollWidth || 0) - (el.clientWidth || 0),
    );
    boxes.push({
      id: el.getAttribute('data-audit-block-id') || 'block',
      label: el.getAttribute('data-audit-label') || el.getAttribute('data-audit-block-id') || 'block',
      kind: el.getAttribute('data-audit-kind') || 'block',
      parentId: el.getAttribute('data-audit-parent-id') || undefined,
      groupId: el.getAttribute('data-audit-group-id') || undefined,
      x: (rect.left - stageRect.left) * scaleX,
      y: (rect.top - stageRect.top) * scaleY,
      w: rect.width * scaleX,
      h: rect.height * scaleY,
      contentOverflowPx,
    });
  }

  // Also check if the root slide body itself overflows vertically.
  const bodyOverflow = Math.max(0, (stageElement.scrollHeight || 0) - (stageElement.clientHeight || 0));
  if (bodyOverflow > (options.overflowTolerancePx ?? DEFAULT_OVERFLOW_TOLERANCE_PX)) {
    boxes.push({
      id: 'slide-root',
      label: '整页内容',
      x: 0,
      y: 0,
      w: width,
      h: height,
      contentOverflowPx: bodyOverflow,
      kind: 'slide-root',
    });
  }

  return auditSlideGeometry(boxes, options);
}

/**
 * Format a compact AI targeted repair prompt referencing exact layout audit issues.
 */
export function buildLayoutRepairPrompt(slideTitle, auditReport) {
  const summary = (auditReport?.issues || [])
    .slice(0, 8)
    .map((issue) => `- [${issue.type}] ${issue.label}: ${issue.message}`)
    .join('\n');
  return [
    `请定向修复当前页面「${slideTitle || '当前页'}」的排版越界与重叠问题，保持核心信息不丢失：`,
    summary,
    '优先通过精简冗余措辞、调整字号/间距或切换更合适的布局来消除全部异常，确保每个内容块都完整落在 1280×720 画布安全区内且互不遮挡。',
  ].filter(Boolean).join('\n');
}

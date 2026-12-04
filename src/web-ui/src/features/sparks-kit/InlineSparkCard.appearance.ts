import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

/**
 * Chrome around an inline Spark. The guest document remains an opaque origin
 * and is intentionally outside the host appearance contract; only the title
 * bar, action strip, permission badge, and frame container are themeable.
 */
export const inlineSparkCardAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'inline-spark-card',
  parts: [
    { id: 'root', visualRole: 'card' },
    { id: 'topbar', visualRole: 'toolbar' },
    { id: 'status', propertyProfile: 'paint', visualRole: 'decoration' },
    { id: 'title', visualRole: 'content' },
    { id: 'permissions', propertyProfile: 'control', visualRole: 'toolbar' },
    { id: 'permission', propertyProfile: 'control', visualRole: 'control' },
    { id: 'actions', propertyProfile: 'control', visualRole: 'toolbar' },
    { id: 'action', propertyProfile: 'control', visualRole: 'control' },
    { id: 'body', visualRole: 'content' },
    { id: 'frame', propertyProfile: 'paint', visualRole: 'content' },
    { id: 'error', visualRole: 'content' },
  ],
  states: [
    { id: 'ready', selector: { kind: 'self', suffix: '[data-openbitfun-state~="ready"]' } },
    { id: 'running', selector: { kind: 'self', suffix: '[data-openbitfun-state~="running"]' } },
    { id: 'error', selector: { kind: 'self', suffix: '[data-openbitfun-state~="error"]' } },
    { id: 'stopped', selector: { kind: 'self', suffix: '[data-openbitfun-state~="stopped"]' } },
  ],
};

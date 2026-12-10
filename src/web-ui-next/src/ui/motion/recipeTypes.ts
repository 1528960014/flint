import type { ComponentPropsWithRef, Key, ReactNode } from 'react';

// Native hosts accept refs, ARIA, classes and ordinary events. Motion's drag
// and animation lifecycle callbacks are not native DOM event handlers.
type Host<Tag extends 'div' | 'ul' | 'span' | 'button'> = Omit<
  ComponentPropsWithRef<Tag>, 'onDrag' | 'onDragStart' | 'onDragEnd' | 'onAnimationStart'
>;

export type PresencePreset =
  | 'sidebarPeek' | 'command' | 'menu' | 'tooltip' | 'sheet'
  | 'scene' | 'message' | 'thought' | 'toast';

export interface SpringPresenceProps extends Host<'div'> {
  /** Keep the boundary mounted and change present to play an exit. */
  present: boolean;
  preset?: PresencePreset;
  /** Change to transition between distinct scenes; keep stable for reversals. */
  presenceKey?: Key;
  /** Opt in to animating already-present content on the first paint. */
  initial?: boolean;
}

export interface LayoutListProps<T> extends Omit<Host<'ul'>, 'children'> {
  items: readonly T[];
  /** Stable identity, never the visual index. */
  getKey: (item: T) => Key;
  renderItem: (item: T, index: number) => ReactNode;
  itemClassName?: string;
  initial?: boolean;
}

export interface SharedElementProps extends Host<'div'> {
  /** Unique to this transition pair (scope repeated widgets separately). */
  layoutId: string;
  layout?: true | 'position' | 'size';
}

export interface PressScaleProps extends ComponentPropsWithRef<'button'> {
  /** A single native button remains the fixed hit / focus target. */
  pressedScale?: number;
  /** Paint, padding and border for the non-interactive face that actually scales. */
  faceClassName?: string;
}

export interface SpringPillProps extends Omit<Host<'span'>, 'children'> {
  /** Use the same id on the selected item across renders, unique per group. */
  layoutId: string;
  active?: boolean;
}

export interface DragReleaseProps extends Host<'div'> {
  /** Decorative elastic displacement only; release returns to the origin.
   * Never bind a command solely to dragging. Keep actions native controls. */
  axis?: 'x' | 'y' | 'both';
  disabled?: boolean;
  elasticity?: number;
}

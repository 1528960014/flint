// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SubagentAvatar } from './SubagentAvatar';
import { resolveSubagentAvatarPresentation } from './avatarResolver';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('SubagentAvatar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders a scene-graph character with deterministic identity and lifecycle state', () => {
    act(() => {
      root.render(
        <SubagentAvatar
          sessionId="child"
          name="parser-review"
          size={28}
          status="running"
          motion
        />,
      );
    });

    const avatar = container.querySelector('[data-openbitfun-component="subagent-avatar"]');
    const presentation = resolveSubagentAvatarPresentation('child');
    expect(avatar?.getAttribute('data-openbitfun-avatar-id')).toBe(presentation.avatarId);
    expect(avatar?.getAttribute('data-openbitfun-state')).toBe('running');
    expect(avatar?.getAttribute('data-character-pack')).toBe('heroes');
    expect(avatar?.getAttribute('style')).toContain('28px');
    const charEl = container.querySelector('.scene-graph-character');
    expect(charEl?.getAttribute('data-character-state')).toBe('edit');
  });

  it('maps completed and error states to static done and dizzy character states', () => {
    act(() => {
      root.render(
        <SubagentAvatar
          sessionId="restored-child-session"
          size={22}
          status="completed"
        />,
      );
    });

    let charEl = container.querySelector('.scene-graph-character');
    expect(charEl?.getAttribute('data-character-state')).toBe('done');
    expect(container.querySelector('[data-subagent-motion-art]')).toBeNull();

    act(() => {
      root.render(
        <SubagentAvatar
          sessionId="restored-child-session"
          size={22}
          status="error"
        />,
      );
    });
    charEl = container.querySelector('.scene-graph-character');
    expect(charEl?.getAttribute('data-character-state')).toBe('dizzy');
  });
});

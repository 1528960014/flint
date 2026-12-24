// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import AssistantAvatar from '@/shared/ui/AssistantAvatar/AssistantAvatar';
import {
  formatAssistantCharacterPresetId,
  resolveAssistantAvatarPreset,
} from '@/shared/ui/AssistantAvatar/assistantAvatarPresets';
import { serializeAssistantAvatarValue } from '@/shared/ui/AssistantAvatar/assistantAvatarSelection';
import { parseIdentityDocument, serializeIdentityDocument } from '@/app/scenes/my-agent/identityDocument';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe('AssistantAvatar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('renders a scene-graph character for explicit character-pack presets and preserves identity documents', () => {
    const presetId = formatAssistantCharacterPresetId('heroes', 7);
    const identity = parseIdentityDocument([
      '---', 'name: Existing assistant', `avatar: ${presetId}`, 'emoji: 🧭',
      '---', '', 'Existing persona', '',
    ].join('\n'));
    act(() => {
      root.render(<AssistantAvatar presetId={identity.avatar} emoji={identity.emoji} size={28} />);
    });

    const avatar = container.querySelector('[data-openbitfun-component="assistant-avatar"]');
    expect(avatar?.getAttribute('data-openbitfun-family')).toBe('heroes');
    expect(avatar?.getAttribute('data-openbitfun-preset')).toBe('heroes:7');
    expect(avatar?.getAttribute('style')).toContain('28px');
    expect(container.querySelector('.scene-graph-character')).toBeTruthy();
    expect(parseIdentityDocument(serializeIdentityDocument(identity))).toEqual(identity);
    expect(identity.avatar).toBe(presetId);
  });

  it('keeps the legacy emoji when a preset id is missing or unknown', () => {
    act(() => {
      root.render(<AssistantAvatar presetId="future-avatar" emoji="🧭" stableKey="assistant-1" />);
    });

    const avatar = container.querySelector('[data-openbitfun-component="assistant-avatar"]');
    expect(avatar?.getAttribute('data-openbitfun-family')).toBe('emoji');
    expect(avatar?.textContent).toContain('🧭');
  });

  it.each([undefined, 'assistant-1', 'assistant-2'])('defaults identity %s to a stable tufts character', (stableKey) => {
    const selected = resolveAssistantAvatarPreset(undefined, stableKey);
    expect(selected.packId).toBe('tufts');
    expect(resolveAssistantAvatarPreset(undefined, stableKey)).toEqual(selected);
  });

  it('maps semantic sizes to shared control-height tokens', () => {
    act(() => {
      root.render(<AssistantAvatar presetId={formatAssistantCharacterPresetId('tufts', 0)} size="lg" />);
    });

    const avatar = container.querySelector<HTMLElement>(
      '[data-openbitfun-component="assistant-avatar"]',
    );
    expect(avatar?.dataset.size).toBe('lg');
    expect(avatar?.style.getPropertyValue('--assistant-avatar-size')).toBe('');
  });

  it('renders the default character without discarding the accessible identity', () => {
    act(() => {
      root.render(
        <AssistantAvatar
          name="Claw"
          decorative={false}
        />,
      );
    });

    const avatar = container.querySelector('[data-openbitfun-component="assistant-avatar"]');
    expect(avatar?.getAttribute('data-openbitfun-family')).toBe('tufts');
    expect(avatar?.getAttribute('data-openbitfun-preset')).toBe('tufts:0');
    expect(avatar?.getAttribute('aria-label')).toBe('Claw avatar');
    expect(container.querySelector('.scene-graph-character')).toBeTruthy();
  });

  it('supports serialized character presets and custom uploaded images', () => {
    const serialized = serializeAssistantAvatarValue({
      packId: 'heroes',
      characterIndex: 3,
      color: 'var(--openbitfun-color-surface-subtle)',
      customImage: null,
    });
    expect(serialized).toBe('flint-char:v1:heroes:3');

    act(() => {
      root.render(
        <AssistantAvatar
          presetId="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
          size={28}
        />,
      );
    });
    expect(container.querySelector('.assistant-avatar__image.is-custom')).toBeTruthy();
  });
});

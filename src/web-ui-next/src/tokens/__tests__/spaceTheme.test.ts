import { describe, expect, it } from 'vitest';
import { compactUiLabel, spaceThemeStyle } from '..';

const tint = (id?: string | null, color?: unknown) => spaceThemeStyle(id, color)['--flint-space-accent'];
describe('space material inputs', () => {
  it('assigns a deterministic skin role rather than emitting a raw ID as CSS', () => {
    expect(tint()).toBe('var(--flint-accent)');
    expect(tint(null)).toBe(tint());
    expect(tint('助理🌐/one')).toBe(tint('助理🌐/one'));
    expect(tint('desk-0')).not.toBe(tint('desk-1'));
    expect(tint('url(https://example.invalid)')).toMatch(/^var\(--flint-(accent|info|success|warning)\)$/);
  });
  it('accepts opaque hex only and falls back without interpreting imported metadata', () => {
    for (const ok of ['#F80', '#aAcC00']) expect(tint('desk-0', ok)).toBe(ok);
    for (const bad of ['red', '#1234', '#abc; color:red', 'var(--ink)', null, 42, {}])
      expect(tint('desk-0', bad)).toBe(tint('desk-0'));
  });
  it('joins Han to Latin/digits in built-in labels without joining Latin words', () => {
    expect(compactUiLabel('使用 Super Agent 和 2 个工具')).toBe('使用Super Agent和2个工具');
  });
});

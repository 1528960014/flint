import { describe, expect, it } from 'vitest';
import { cn } from '../cn';

describe('cn semantic font-size merge', () => {
  it('keeps text color classes alongside custom @theme font-size tokens', () => {
    expect(cn('text-accent-fg', 'text-label')).toBe('text-accent-fg text-label');
    expect(cn('text-text-muted', 'text-meta')).toBe('text-text-muted text-meta');
    expect(cn('text-danger', 'text-control')).toBe('text-danger text-control');
    expect(cn('text-text', 'text-body')).toBe('text-text text-body');
  });

  it('merges conflicting font-size tokens cleanly without dropping color', () => {
    expect(cn('text-accent-fg text-label', 'text-meta')).toBe('text-accent-fg text-meta');
    expect(cn('text-text-muted text-xs', 'text-label')).toBe('text-text-muted text-label');
  });
});

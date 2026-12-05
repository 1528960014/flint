import { describe, expect, it } from 'vitest';
import {
  isCurrentSessionArtifactUri,
  isSessionArtifactUriScheme,
  resolveSessionArtifactUri,
} from './sessionArtifactUri';

describe('resolveSessionArtifactUri', () => {
  const scope = { workspaceId: 'ws-alpha', sessionId: 'sess-42' };

  it('rewrites openbitfun://current-session/ and flint://current-session/ URIs to runtime URIs', () => {
    expect(
      resolveSessionArtifactUri('openbitfun://current-session/artifacts/report.md', scope),
    ).toBe('openbitfun://runtime/ws-alpha/sessions/sess-42/artifacts/report.md');

    expect(
      resolveSessionArtifactUri('flint://current-session/artifacts/nested/plan.md', scope),
    ).toBe('openbitfun://runtime/ws-alpha/sessions/sess-42/artifacts/nested/plan.md');

    expect(
      resolveSessionArtifactUri('FLINT://current-session/./artifacts//report.md', scope),
    ).toBe('openbitfun://runtime/ws-alpha/sessions/sess-42/artifacts/report.md');
  });

  it('preserves #L... and :line suffixes across rewrites', () => {
    expect(
      resolveSessionArtifactUri('openbitfun://current-session/artifacts/code.ts#L12-L24', scope),
    ).toBe('openbitfun://runtime/ws-alpha/sessions/sess-42/artifacts/code.ts#L12-L24');

    expect(
      resolveSessionArtifactUri('flint://current-session/artifacts/code.ts:42', scope),
    ).toBe('openbitfun://runtime/ws-alpha/sessions/sess-42/artifacts/code.ts:42');

    expect(
      resolveSessionArtifactUri('openbitfun://current-session/artifacts/code.ts:42:8', scope),
    ).toBe('openbitfun://runtime/ws-alpha/sessions/sess-42/artifacts/code.ts:42:8');

    expect(
      resolveSessionArtifactUri('flint://runtime/ws-alpha/sessions/sess-42/out.txt#L5', scope),
    ).toBe('openbitfun://runtime/ws-alpha/sessions/sess-42/out.txt#L5');
  });

  it('rejects path traversal, unknown scopes, empty paths, and missing scope IDs', () => {
    const invalidUris = [
      'openbitfun://current-session/../secret.txt',
      'flint://current-session/artifacts/../../secret.txt',
      'openbitfun://current-session/%2e%2e/secret.txt',
      'openbitfun://current-session/artifacts/..%5csecret.txt',
      'openbitfun://current-session/',
      'flint://current-session/.',
      'openbitfun://unknown-scope/artifacts/a.md',
      'flint://other/a.md',
      'openbitfun://runtime/ws-alpha/../escape.txt',
      'openbitfun://runtime/ws-alpha/',
      'openbitfun://runtime/',
    ];

    for (const uri of invalidUris) {
      expect(resolveSessionArtifactUri(uri, scope), uri).toBeNull();
    }

    expect(resolveSessionArtifactUri('openbitfun://current-session/a.md', {})).toBeNull();
    expect(resolveSessionArtifactUri('openbitfun://current-session/a.md', { workspaceId: 'ws-alpha' })).toBeNull();
    expect(resolveSessionArtifactUri('openbitfun://current-session/a.md', { sessionId: 'sess-42' })).toBeNull();
    expect(resolveSessionArtifactUri('openbitfun://current-session/a.md', { workspaceId: '../bad', sessionId: 'sess-42' })).toBeNull();
  });

  it('passes non-artifact paths through unchanged', () => {
    expect(resolveSessionArtifactUri('src/app.ts', scope)).toBe('src/app.ts');
    expect(resolveSessionArtifactUri('/work/src/app.ts#L10', scope)).toBe('/work/src/app.ts#L10');
    expect(resolveSessionArtifactUri('https://example.com/docs', scope)).toBe('https://example.com/docs');
    expect(isSessionArtifactUriScheme('openbitfun://current-session/a.md')).toBe(true);
    expect(isSessionArtifactUriScheme('flint://current-session/a.md')).toBe(true);
    expect(isCurrentSessionArtifactUri('flint://current-session/a.md')).toBe(true);
    expect(isSessionArtifactUriScheme('/work/a.md')).toBe(false);
  });
});

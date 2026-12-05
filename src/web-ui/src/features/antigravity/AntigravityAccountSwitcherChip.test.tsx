import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readRelative(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
    .replace(/\r\n?/g, '\n');
}

describe('Antigravity account chip breathing light & responsive floating composer', () => {
  it('renders GPU-composited breathing light states on the account chip dot', () => {
    const tsx = readRelative('./AntigravityAccountSwitcherChip.tsx');
    const scss = readRelative('./AntigravityAccountSwitcherChip.scss');

    expect(tsx).toContain("const dotTone = activeSummary?.overallTone ?? 'muted';");
    expect(tsx).toContain('data-status-tone={dotTone}');
    expect(scss).toContain('@keyframes openbitfun-antigravity-dot-core-breathe');
    expect(scss).toContain('@keyframes openbitfun-antigravity-dot-halo-breathe');
    expect(scss).toContain('@keyframes openbitfun-antigravity-dot-halo-danger');
    expect(scss).toContain('@media (prefers-reduced-motion: reduce)');
  });

  it('optically aligns ASCII/email labels against the centered status dot and chevron', () => {
    const tsx = readRelative('./AntigravityAccountSwitcherChip.tsx');
    const scss = readRelative('./AntigravityAccountSwitcherChip.scss');

    expect(tsx).toContain('openbitfun-antigravity-chip__label--latin-lower');
    expect(tsx).toContain('openbitfun-antigravity-chip__label--latin');
    expect(scss).toContain('&--latin-lower');
    expect(scss).toContain("font-family: 'OpenBitFun HarmonyOS Sans'");
    expect(scss).toContain('transform: translateY(-1px);');
  });

  it('keeps only model, effort, editor, and send controls at narrow floating widths', () => {
    const chatInputScss = readRelative('../../flow_chat/components/ChatInput.scss');
    const toolbarScss = readRelative('../../flow_chat/components/toolbar-mode/ToolbarMode.scss');

    expect(chatInputScss).toContain('grid-template-columns: auto minmax(0, 1fr);');
    expect(chatInputScss).toContain('@container chat-input (max-width: 860px)');
    expect(chatInputScss).toContain('@container chat-input (max-width: 700px)');
    expect(chatInputScss).toContain('@container chat-input (max-width: 570px)');
    expect(chatInputScss).toContain('@container chat-input (max-width: 500px)');
    expect(chatInputScss).toMatch(
      /@container chat-input \(max-width: 500px\)[\s\S]*?> \[data-openbitfun-part='startActions'\] \{[\s\S]*?display: none;/,
    );
    expect(chatInputScss).toMatch(
      /@container chat-input \(max-width: 500px\)[\s\S]*?\.openbitfun-antigravity-chip,[\s\S]*?\.openbitfun-chat-input__context-ring-btn \{[\s\S]*?display: none;/,
    );
    expect(chatInputScss).toMatch(
      /@container chat-input \(max-width: 500px\)[\s\S]*?\.openbitfun-model-selector__trigger-reasoning \{[\s\S]*?display: inline-block;/,
    );
    expect(toolbarScss).not.toContain('max-height: 0;');
    expect(toolbarScss).toContain('padding-inline: var(--openbitfun-space-3);');
  });

  it('mounts WindowResizeLayout in ToolbarMode and avoids DOM cloning on non-compact composers', () => {
    const appLayout = readRelative('../../app/layout/AppLayout.tsx');
    const toolbar = readRelative('../../flow_chat/components/toolbar-mode/ToolbarMode.tsx');
    const chatInput = readRelative('../../flow_chat/components/ChatInput.tsx');
    const mascot = readRelative('../prism-suite/PrismMascotRig.tsx');

    const toolbarBranch = appLayout.slice(
      appLayout.indexOf('if (isToolbarMode) {'),
      appLayout.indexOf('<WorkspaceBody'),
    );
    expect(toolbarBranch).toContain('<WindowResizeLayout />');
    expect(toolbar).toContain('useWindowResizeLayout');
    expect(toolbar).toContain('resizeSuspended={windowMeasurementSuspended || isDraggingWindow}');
    expect(chatInput).toContain('if (!compactComposer) {');
    expect(mascot).toContain('useWindowResizeLayout');
  });
});

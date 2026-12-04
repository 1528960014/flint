/**
 * Floating chat surfaces must render the main window session surface itself,
 * never a reduced copy of it. These assertions exist so the parallel
 * conversation/composer implementations that used to live in each one do not
 * creep back in — those duplicates were always feature subsets and doubled the
 * maintenance cost of every chat change.
 *
 * The floating mini chat bubble (Hello dock) was removed in M3A: the workbench
 * session scene is the single chat surface.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

function readSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8').replace(/\r\n?/g, '\n');
}

describe('floating window mode session surface', () => {
  const path = './ToolbarMode.tsx';
  const source = readSource(path);

  it('composes the shared ChatPane with the shared ChatInput registration', () => {
    expect(source).toContain('<ChatPane');
    expect(source).toContain('showChatInput');
  });

});

describe('workbench session surface', () => {
  it('reuses the session scene chat surface that ChatPane already composes', () => {
    const chatPaneSource = readSource('../../../app/scenes/session/ChatPane.tsx');

    expect(chatPaneSource).toContain(
      "from '../../../flow_chat/components/modern/ModernFlowChatContainer'"
    );
    expect(chatPaneSource).toContain("from '../../../flow_chat/components/ChatInput'");
    expect(chatPaneSource).toContain('registration={chatInputRegistration}');
  });

  it('keeps MiniApp conversation entry through the session scene, not a floating bubble', () => {
    const conversationSource = readSource('../../../app/scenes/sparks/miniAppConversation.ts');
    expect(conversationSource).toContain('openScene(');
    expect(conversationSource).not.toContain('useConversationDockStore');
    expect(conversationSource).not.toContain('dock.add(');
  });

  it('forwards a MiniApp agent turn user-facing label separately from its prompt', () => {
    const bridgeSource = readSource(
      '../../../app/scenes/sparks/hooks/useMiniAppBridge.ts'
    );

    expect(bridgeSource).toContain(
      "typeof params.displayText === 'string' ? params.displayText : undefined"
    );
    expect(bridgeSource).toContain("method === 'chat.completeUserMessage'");
    expect(bridgeSource).toContain('completeMiniAppComposerMessage(');
    expect(bridgeSource).toContain('requestId: detail.requestId');
    expect(bridgeSource).toContain('source: detail.source');
  });
});

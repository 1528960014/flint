import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generateSessionTitle: vi.fn(),
  loadSessionTurns: vi.fn(),
  updateSessionTitle: vi.fn(),
  getSettings: vi.fn(),
  sessions: new Map<string, any>(),
}));

vi.mock('@/infrastructure/api/service-api/AgentAPI', () => ({
  agentAPI: {
    generateSessionTitle: mocks.generateSessionTitle,
  },
}));

vi.mock('@/infrastructure/api/service-api/SessionAPI', () => ({
  sessionAPI: {
    loadSessionTurns: mocks.loadSessionTurns,
  },
}));

vi.mock('@/infrastructure/config/services/AIExperienceConfigService', () => ({
  aiExperienceConfigService: {
    getSettings: mocks.getSettings,
  },
}));

vi.mock('../store/FlowChatStore', () => ({
  FlowChatStore: {
    getInstance: () => ({
      getState: () => ({ sessions: mocks.sessions }),
      updateSessionTitle: mocks.updateSessionTitle,
    }),
  },
}));

import {
  extractPersistedTurnsTitleContext,
  extractSessionTitleContext,
  isLowSignalTitleInput,
  maybeRefineSessionTitleOnTurnComplete,
  regenerateSessionTitleWithAI,
  resetSessionTitleAutoGeneratorState,
  triggerAcpFirstTurnTitleGeneration,
} from './sessionTitleAutoGenerator';

describe('sessionTitleAutoGenerator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.sessions.clear();
    mocks.getSettings.mockReturnValue({ enable_session_title_generation: true });
    mocks.updateSessionTitle.mockResolvedValue(undefined);
    resetSessionTitleAutoGeneratorState();
  });

  it('detects greetings, bare URLs, paths, images, and ultra-short openings as low-signal', () => {
    expect(isLowSignalTitleInput('你好哇，在？')).toBe(true);
    expect(isLowSignalTitleInput('https://github.com/foo/bar')).toBe(true);
    expect(isLowSignalTitleInput('"C:\\Users\\alice\\Downloads\\a.png"')).toBe(true);
    expect(isLowSignalTitleInput('[Image]')).toBe(true);
    expect(isLowSignalTitleInput('在吗')).toBe(true);

    expect(isLowSignalTitleInput('帮我排查 Prism 主题首页背景断层的问题')).toBe(false);
    expect(isLowSignalTitleInput('Fix Antigravity session title generation')).toBe(false);
  });

  it('triggers AI title generation immediately for high-signal ACP first messages', async () => {
    mocks.sessions.set('acp-1', {
      sessionId: 'acp-1',
      title: '帮我排查 Prism 主题首页...',
      titleStatus: 'generating',
      workspaceId: 'ws-1',
      workspacePath: 'D:/repo',
      dialogTurns: [],
    });
    mocks.generateSessionTitle.mockResolvedValue('Prism 主题首页断层排查');

    triggerAcpFirstTurnTitleGeneration('acp-1', '帮我排查 Prism 主题首页背景断层的问题', false);
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.generateSessionTitle).toHaveBeenCalledWith(
      'acp-1',
      '帮我排查 Prism 主题首页背景断层的问题',
      24,
      expect.objectContaining({ workspaceId: 'ws-1' }),
    );
    expect(mocks.updateSessionTitle).toHaveBeenCalledWith('acp-1', 'Prism 主题首页断层排查', 'generated');
  });

  it('uses the text of a structured first ACP message before it is persisted', async () => {
    mocks.sessions.set('structured', { title: 'New Session', workspaceId: 'ws', dialogTurns: [] });
    mocks.generateSessionTitle.mockResolvedValue('Review the changelog');
    triggerAcpFirstTurnTitleGeneration('structured', [{ type: 'input_text', text: 'Review the changelog' }]);
    await Promise.resolve();
    expect(mocks.generateSessionTitle).toHaveBeenCalledWith('structured', 'Review the changelog', 24, expect.anything());
  });

  it('defers low-signal ACP openings and refines title once assistant reply completes', async () => {
    mocks.sessions.set('acp-2', {
      sessionId: 'acp-2',
      title: 'https://github.',
      titleStatus: 'generating',
      workspaceId: 'ws-1',
      dialogTurns: [
        {
          id: 't1',
          userMessage: { content: 'https://github.com/openbitfun/flint' },
          modelRounds: [
            {
              items: [
                {
                  type: 'text',
                  content: '这是一个关于 Flint 桌面端 Spark 微应用架构与沙箱桥接设计的开源仓库，核心包含编译流水线和前端工作台。',
                },
              ],
            },
          ],
        },
      ],
    });
    mocks.generateSessionTitle.mockResolvedValue('Flint Spark 仓库架构解读');

    triggerAcpFirstTurnTitleGeneration('acp-2', 'https://github.com/openbitfun/flint', false);
    expect(mocks.generateSessionTitle).not.toHaveBeenCalled();

    maybeRefineSessionTitleOnTurnComplete('acp-2');
    await Promise.resolve();
    await Promise.resolve();

    expect(mocks.generateSessionTitle).toHaveBeenCalledWith(
      'acp-2',
      'https://github.com/openbitfun/flint',
      24,
      expect.objectContaining({
        assistantReply: expect.stringContaining('Flint 桌面端 Spark'),
      }),
    );
    expect(mocks.updateSessionTitle).toHaveBeenCalledWith('acp-2', 'Flint Spark 仓库架构解读', 'generated');
  });

  it('loads persisted turns when AI-renaming an unopened historical session', async () => {
    mocks.sessions.set('hist-1', {
      sessionId: 'hist-1',
      title: '你好哇，在？',
      workspaceId: 'ws-hist',
      dialogTurns: [],
    });
    mocks.loadSessionTurns.mockResolvedValue([
      {
        userMessage: { content: '帮我写一个局域网剪贴板同步工具' },
        modelRounds: [{ textItems: [{ content: '好的，我们可以用 WebSocket 做一个局域网接力板应用。' }] }],
      },
    ]);
    mocks.generateSessionTitle.mockResolvedValue('局域网剪贴板接力板工具');

    const result = await regenerateSessionTitleWithAI('hist-1');
    expect(result).toBe('局域网剪贴板接力板工具');
    expect(mocks.loadSessionTurns).toHaveBeenCalledWith('hist-1', 'ws-hist');
    expect(mocks.generateSessionTitle).toHaveBeenCalledWith(
      'hist-1',
      '帮我写一个局域网剪贴板同步工具',
      24,
      expect.objectContaining({
        assistantReply: '好的，我们可以用 WebSocket 做一个局域网接力板应用。',
        forceAi: true,
      }),
    );
    expect(mocks.updateSessionTitle).toHaveBeenCalledWith('hist-1', '局域网剪贴板接力板工具', 'generated');
  });

  // Older hosts can return a content block array/envelope instead of a string.
  // Give each shape the same assistant reply: the reply alone is not a user's image.
  const image = { type: 'input_image', image_url: 'data:image/png;base64,AA==' };
  const reply = 'A reply long enough to trigger contextual title generation on the first turn.';
  const turn = (userMessage: Record<string, unknown>) => ({
    userMessage,
    modelRounds: [{ items: [{ type: 'text', content: reply }], textItems: [{ content: reply }] }],
  });
  it.each([
    ['structured prompt', { content: { role: 'user', content: [
      image, { type: 'input_text', text: 'Review' }, { type: 'text', text: 'the changelog' },
    ] } }, 'Review\nthe changelog'],
    ['original display text', { content: '', metadata: { original_text: 'Describe this', images: [{ image_path: '/a.png' }] } }, 'Describe this'],
    ['image block retained by daemon', { content: '', contentBlocks: [image] }, '[Image]'],
    ['persisted image', { content: '', metadata: { images: [{ mime_type: 'image/png', id: 'a' }] } }, '[Image]'],
    ['assistant alone', { content: '' }, null],
    ['invalid attachment receipt', { content: '', hasImages: true, metadata: { images: [{}] } }, null],
    ['non-image attachment', { content: '', metadata: { attachments: [{ mimeType: 'text/plain', id: 'a' }] } }, null],
    ['mixed unsupported content', { content: [image, { type: 'tool_result', content: 'tool output' }] }, null],
    ['not a user message', { content: { role: 'assistant', content: [{ type: 'text', text: 'assistant text' }] } }, null],
  ] as const)('%s has the same live and historical title evidence', (_case, userMessage, expected) => {
    const turns = [turn(userMessage)];
    const value = expected === null ? null : { userMessage: expected, assistantReply: reply };
    expect(extractSessionTitleContext({ dialogTurns: turns as any })).toEqual(value);
    expect(extractPersistedTurnsTitleContext(turns as any)).toEqual(value);
  });

  it('sends authored text instead of an image placeholder when text arrives in the second turn', async () => {
    mocks.sessions.set('mixed', { title: '[Image]', workspaceId: 'ws', dialogTurns: [] });
    mocks.loadSessionTurns.mockResolvedValue([turn({ content: [image] }), turn({ content: 'Fix scrolling' })]);
    mocks.generateSessionTitle.mockResolvedValue('Fix scrolling');
    await regenerateSessionTitleWithAI('mixed');
    expect(mocks.generateSessionTitle).toHaveBeenCalledWith('mixed', 'Fix scrolling', 24, expect.anything());
  });

  it('does not request a title for an assistant-only turn or an internal runtime child', async () => {
    mocks.generateSessionTitle.mockResolvedValue('[Image]');
    mocks.sessions.set('empty', { title: 'New Session', workspaceId: 'ws', dialogTurns: [turn({ content: '' })] });
    maybeRefineSessionTitleOnTurnComplete('empty');
    mocks.loadSessionTurns.mockResolvedValue([turn({ content: '' })]);
    expect(await regenerateSessionTitleWithAI('empty')).toBeNull();

    mocks.sessions.set('child', { title: 'New Session', sessionKind: 'subagent',
      dialogTurns: [turn({ content: 'Inspect the failing assertion' })] });
    triggerAcpFirstTurnTitleGeneration('child', 'Inspect the failing assertion');
    maybeRefineSessionTitleOnTurnComplete('child');
    expect(mocks.generateSessionTitle).not.toHaveBeenCalled();
    expect(mocks.updateSessionTitle).not.toHaveBeenCalled();
  });

  it('extracts multi-turn user and assistant snippets cleanly', () => {
    const ctx = extractSessionTitleContext({
      dialogTurns: [
        {
          id: 't1',
          userMessage: { content: '你好' },
          modelRounds: [{ items: [{ type: 'text', content: '你好！有什么可以帮你的？' }] }],
        },
        {
          id: 't2',
          userMessage: { content: '帮我重做 Spark 首页' },
          modelRounds: [{ items: [{ type: 'text', content: '我先给你做一个可交互 HTML 预览方案。' }] }],
        },
      ] as any,
    });
    expect(ctx?.userMessage).toContain('帮我重做 Spark 首页');
    expect(ctx?.assistantReply).toContain('HTML 预览方案');
  });
});

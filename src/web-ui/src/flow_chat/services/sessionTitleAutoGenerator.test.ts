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

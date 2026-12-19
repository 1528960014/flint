// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TurnFailureNoticeItem } from './TurnFailureNoticeItem';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TRANSLATIONS: Record<string, string> = {
  'errors:ai.authError': 'API authentication failed',
  'errors:ai.authErrorSuggestion': 'The API key is invalid or expired. Check the model configuration.',
  'errors:ai.networkError': 'Connection failed',
  'errors:ai.networkErrorSuggestion': 'Could not reach the model service. Check your connection and retry.',
  'errors:ai.actions.retry': 'Retry',
  'errors:ai.actions.copyDiagnostics': 'Copy diagnostics',
  'errors:ai.actions.switchModel': 'Switch model',
  'turnFailure.showDetails': 'Show technical details',
  'turnFailure.hideDetails': 'Hide technical details',
  'turnFailure.provider': 'Provider',
  'turnFailure.errorCode': 'Error code',
  'turnFailure.httpStatus': 'HTTP status',
  'turnFailure.requestId': 'Request ID',
  'turnFailure.providerError': 'Provider error',
  'turnFailure.copy': 'Copy error',
  'turnFailure.copied': 'Copied',
};

const { sendMessageMock, getFlowChatStateMock } = vi.hoisted(() => ({
  sendMessageMock: vi.fn(),
  getFlowChatStateMock: vi.fn(),
}));

vi.mock('../../services/FlowChatManager', () => ({
  flowChatManager: {
    sendMessage: sendMessageMock,
    getFlowChatState: getFlowChatStateMock,
  },
}));

vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({
    t: (key: string) => TRANSLATIONS[key] ?? key,
  }),
}));

vi.mock('@openbitfun/ui', () => ({
  Icon: ({ name }: { name: string }) => <span data-openbitfun-component="icon" data-openbitfun-name={name} />,
  OverflowText: ({ children, behavior: _behavior, marqueeActive: _marqueeActive, ...props }: any) => <span {...props}>{children}</span>,
  Tooltip: ({ content, children }: { content: string; children: React.ReactElement }) => (
    <span data-tooltip={content}>{children}</span>
  ),
}));

describe('TurnFailureNoticeItem', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    sendMessageMock.mockReset().mockResolvedValue(undefined);
    getFlowChatStateMock.mockReset();
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
  });

  it('keeps the failure summary on one row and exposes details through an icon button', () => {
    act(() => {
      root.render(
        <TurnFailureNoticeItem
          error="Invalid API key"
          errorDetail={{ category: 'auth', rawMessage: 'Invalid API key' }}
        />,
      );
    });

    const header = container.querySelector('.turn-failure-notice__header');
    const summary = container.querySelector('.turn-failure-notice__summary');
    const toggle = container.querySelector<HTMLButtonElement>('.turn-failure-notice__details-toggle');
    expect(header).not.toBeNull();
    expect(summary?.textContent).toBe(
      'API authentication failedThe API key is invalid or expired. Check the model configuration.',
    );
    expect(toggle?.textContent).toBe('');
    expect(toggle?.getAttribute('aria-label')).toBe('Show technical details');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(container.textContent).not.toContain('Provider error');
  });

  it('expands raw diagnostics and copies the original error', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    await act(async () => {
      root.render(
        <TurnFailureNoticeItem
          error="Invalid API key"
          errorDetail={{
            category: 'auth',
            provider: 'OpenAI',
            httpStatus: 401,
            rawMessage: 'Invalid API key',
          }}
        />,
      );
    });

    const toggle = container.querySelector<HTMLButtonElement>('.turn-failure-notice__details-toggle');
    act(() => toggle?.click());

    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(toggle?.getAttribute('aria-label')).toBe('Hide technical details');
    expect(container.querySelector('.turn-failure-notice__raw-error pre')?.textContent).toBe('Invalid API key');

    const copyButton = container.querySelector<HTMLButtonElement>('.turn-failure-notice__copy');
    await act(async () => {
      copyButton?.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith('Invalid API key');
  });

  it('offers a retry action for a 0-round connection failure and resubmits the original message', async () => {
    getFlowChatStateMock.mockReturnValue({
      sessions: new Map([[
        'session-1',
        {
          sessionId: 'session-1',
          mode: 'Standard',
          dialogTurns: [{
            id: 'turn-1',
            agentType: 'Standard',
            userMessage: { id: 'user-1', content: '帮我查一下天气', timestamp: 900 },
          }],
        },
      ]]),
    });

    await act(async () => {
      root.render(
        <TurnFailureNoticeItem
          error="could not reach the service: error sending request: client error (Connect): tls handshake eof"
          errorDetail={{
            category: 'unknown',
            rawMessage: 'could not reach the service: error sending request: client error (Connect): tls handshake eof',
            retryable: false,
          }}
          turnId="turn-1"
        />,
      );
    });

    const actions = Array.from(container.querySelectorAll<HTMLButtonElement>('.turn-failure-notice__action'));
    const retryButton = actions.find(button => button.dataset.openbitfunAction === 'retry');
    expect(retryButton).toBeDefined();
    // switch_model has no wired-up behavior here and must not render as a dead button.
    expect(actions.find(button => button.dataset.openbitfunAction === 'switch_model')).toBeUndefined();

    await act(async () => {
      retryButton?.click();
      await Promise.resolve();
    });

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith(
      '帮我查一下天气',
      'session-1',
      '帮我查一下天气',
      'Standard',
    );
  });

  it('keeps retry as a no-op when the owning turn is no longer projected', async () => {
    getFlowChatStateMock.mockReturnValue({ sessions: new Map() });

    await act(async () => {
      root.render(
        <TurnFailureNoticeItem
          error="could not reach the service: tls handshake eof"
          errorDetail={{ category: 'unknown', retryable: false }}
          turnId="gone-turn"
        />,
      );
    });

    const retryButton = container.querySelector<HTMLButtonElement>(
      '.turn-failure-notice__action[data-openbitfun-action="retry"]',
    );
    await act(async () => {
      retryButton?.click();
      await Promise.resolve();
    });

    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('hides retry for a materialized placeholder turn and never resends the placeholder text', async () => {
    getFlowChatStateMock.mockReturnValue({
      sessions: new Map([[
        'session-1',
        {
          sessionId: 'session-1',
          mode: 'Standard',
          dialogTurns: [{
            id: 'turn-1',
            agentType: 'Standard',
            userMessage: { id: 'user-1', content: '消息未能送达模型服务', timestamp: 900 },
            undeliveredUserMessage: true,
          }],
        },
      ]]),
    });

    await act(async () => {
      root.render(
        <TurnFailureNoticeItem
          error="could not reach the service: error sending request: client error (Connect): tls handshake eof"
          errorDetail={{
            category: 'unknown',
            rawMessage: 'could not reach the service: error sending request: client error (Connect): tls handshake eof',
            retryable: false,
          }}
          turnId="turn-1"
        />,
      );
    });

    const actions = Array.from(container.querySelectorAll<HTMLButtonElement>('.turn-failure-notice__action'));
    // Retry and wait_and_retry must not render: the turn only holds the
    // localized placeholder, so there is nothing real to resend.
    expect(actions.find(button => button.dataset.openbitfunAction === 'retry')).toBeUndefined();
    expect(actions.find(button => button.dataset.openbitfunAction === 'wait_and_retry')).toBeUndefined();
    // Diagnostics stay copyable.
    expect(actions.find(button => button.dataset.openbitfunAction === 'copy_diagnostics')).toBeDefined();

    const copyButton = actions.find(button => button.dataset.openbitfunAction === 'copy_diagnostics');
    await act(async () => {
      copyButton?.click();
      await Promise.resolve();
    });
    // No accidental send through any action path.
    expect(sendMessageMock).not.toHaveBeenCalled();
  });

  it('still resends the original message when the failure event carried a real user input', async () => {
    getFlowChatStateMock.mockReturnValue({
      sessions: new Map([[
        'session-1',
        {
          sessionId: 'session-1',
          mode: 'Standard',
          dialogTurns: [{
            id: 'turn-2',
            agentType: 'Standard',
            userMessage: { id: 'user-2', content: '帮我查一下天气', timestamp: 900 },
            undeliveredUserMessage: false,
          }],
        },
      ]]),
    });

    await act(async () => {
      root.render(
        <TurnFailureNoticeItem
          error="could not reach the service: tls handshake eof"
          errorDetail={{ category: 'unknown', retryable: false }}
          turnId="turn-2"
        />,
      );
    });

    const retryButton = container.querySelector<HTMLButtonElement>(
      '.turn-failure-notice__action[data-openbitfun-action="retry"]',
    );
    expect(retryButton).toBeDefined();
    await act(async () => {
      retryButton?.click();
      await Promise.resolve();
    });

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledWith(
      '帮我查一下天气',
      'session-1',
      '帮我查一下天气',
      'Standard',
    );
  });
});

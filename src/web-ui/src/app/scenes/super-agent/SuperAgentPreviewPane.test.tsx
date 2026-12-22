// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SuperAgentPreviewPane from './SuperAgentPreviewPane';
import {
  loadDismissedArtifactIds,
  saveDismissedArtifactIds,
  type SuperAgentArtifact,
} from './superAgentArtifacts';

const mocks = vi.hoisted(() => ({
  workspacePathExists: vi.fn(),
  getFileMetadata: vi.fn(),
}));

vi.mock('@/infrastructure/api', () => ({
  workspaceAPI: {
    workspacePathExists: mocks.workspacePathExists,
    getFileMetadata: mocks.getFileMetadata,
  },
}));

vi.mock('@/app/components/panels/base/FlexiblePanel', () => ({
  default: ({ content }: { content: { type: string; title?: string } }) => (
    <div data-testid="mock-flexible-panel">{content.type}:{content.title}</div>
  ),
}));

vi.mock('@/app/components/AssistantAvatar', () => ({
  AssistantAvatar: () => null,
}));

vi.mock('@openbitfun/ui', () => ({
  Button: ({ children, onClick, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button onClick={onClick} {...rest}>{children}</button>
  ),
}));

const imageArtifact: SuperAgentArtifact = {
  id: 'session-file:m1:dog.png',
  kind: 'image',
  title: 'dog.png',
  subtitle: 'C:\\ws\\.openbitfun\\generated-images\\dog.png',
  sourceLabel: '小魔 · 会话产物',
  assistantId: 'assistant-a',
  assistantName: '小魔',
  workspaceId: 'ws-a',
  filePath: 'C:\\ws\\.openbitfun\\generated-images\\dog.png',
};

describe('SuperAgentPreviewPane missing artifact handling', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    window.localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('flags a deleted local file artifact and lets the user dismiss it from the list', async () => {
    mocks.workspacePathExists.mockResolvedValue(false);
    const onDismissArtifact = vi.fn();

    await act(async () => {
      root.render(
        <SuperAgentPreviewPane
          artifacts={[imageArtifact]}
          overview={null}
          assistants={[]}
          selectedArtifactId={imageArtifact.id}
          isActive
          isDraggingSplit={false}
          busyAction={null}
          onSelectArtifact={vi.fn()}
          onPinTarget={vi.fn()}
          onUnpinTarget={vi.fn()}
          onDismissArtifact={onDismissArtifact}
          onQuoteToChief={vi.fn()}
          onOpenLiveTarget={vi.fn()}
          onApproveSingle={vi.fn()}
        />,
      );
    });

    expect(mocks.workspacePathExists).toHaveBeenCalledWith('ws-a', imageArtifact.filePath);
    expect(container.querySelector('[data-testid="sa-preview-missing-banner"]')?.textContent).toContain('原文件不存在');
    expect(container.textContent).toContain('已失效');

    const hideBtn = container.querySelector<HTMLButtonElement>('[data-testid="sa-preview-missing-action"]');
    expect(hideBtn).not.toBeNull();
    await act(async () => {
      hideBtn!.click();
    });
    expect(onDismissArtifact).toHaveBeenCalledWith(imageArtifact.id);
  });

  it('does not show the missing banner when the file exists and supports restoring dismissed artifacts', async () => {
    mocks.workspacePathExists.mockResolvedValue(true);
    const onRestoreDismissedArtifacts = vi.fn();

    await act(async () => {
      root.render(
        <SuperAgentPreviewPane
          artifacts={[imageArtifact]}
          overview={null}
          assistants={[]}
          selectedArtifactId={imageArtifact.id}
          isActive
          isDraggingSplit={false}
          busyAction={null}
          dismissedCount={2}
          onSelectArtifact={vi.fn()}
          onPinTarget={vi.fn()}
          onUnpinTarget={vi.fn()}
          onDismissArtifact={vi.fn()}
          onRestoreDismissedArtifacts={onRestoreDismissedArtifacts}
          onQuoteToChief={vi.fn()}
          onOpenLiveTarget={vi.fn()}
          onApproveSingle={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('[data-testid="sa-preview-missing-banner"]')).toBeNull();
    const restoreBtn = container.querySelector<HTMLButtonElement>('[data-testid="sa-preview-restore-dismissed"]');
    expect(restoreBtn?.textContent).toContain('已隐藏 2 项');
    await act(async () => {
      restoreBtn!.click();
    });
    expect(onRestoreDismissedArtifacts).toHaveBeenCalledOnce();
  });

  it('persists and clears dismissed artifact IDs per surface', () => {
    saveDismissedArtifactIds('local', ['a', 'b', 'a', '']);
    expect(loadDismissedArtifactIds('local')).toEqual(['a', 'b']);
    expect(loadDismissedArtifactIds('peer-1')).toEqual([]);
    saveDismissedArtifactIds('local', []);
    expect(loadDismissedArtifactIds('local')).toEqual([]);
  });
});

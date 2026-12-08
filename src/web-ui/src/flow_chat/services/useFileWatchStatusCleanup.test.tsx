/** @vitest-environment jsdom */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  unlistenStatus: vi.fn(),
  offSettled: vi.fn(),
  getFileWatchStatus: vi.fn(),
  retryFileWatch: vi.fn(),
}));

vi.mock('@/infrastructure/api', () => ({
  api: {
    listen: vi.fn(() => mocks.unlistenStatus),
  },
  workspaceAPI: {
    getFileWatchStatus: mocks.getFileWatchStatus,
    retryFileWatch: mocks.retryFileWatch,
  },
}));

vi.mock('@/infrastructure/event-bus', () => ({
  globalEventBus: {
    on: vi.fn(() => mocks.offSettled),
  },
}));

import { useFileWatchStatus } from '@/tools/file-system/hooks/useFileWatchStatus';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function Probe({ enabled }: { enabled: boolean }) {
  useFileWatchStatus(enabled);
  return null;
}

describe('useFileWatchStatus cleanup', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getFileWatchStatus.mockResolvedValue({ healthy: true, watchedPaths: [] });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('calls both unlisten and offSettled on unmount and when disabled', async () => {
    await act(async () => {
      root.render(<Probe enabled={true} />);
    });

    expect(mocks.offSettled).not.toHaveBeenCalled();
    expect(mocks.unlistenStatus).not.toHaveBeenCalled();

    await act(async () => {
      root.render(<Probe enabled={false} />);
    });

    expect(mocks.unlistenStatus).toHaveBeenCalledTimes(1);
    expect(mocks.offSettled).toHaveBeenCalledTimes(1);
  });
});

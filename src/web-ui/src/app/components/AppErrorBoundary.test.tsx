/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppErrorBoundary, formatErrorBoundaryReport } from './AppErrorBoundary';

const mocks = vi.hoisted(() => ({
  logError: vi.fn(),
  getRuntimeLoggingInfo: vi.fn(),
}));

vi.mock('@/shared/utils/logger', () => ({
  createLogger: () => ({
    error: mocks.logError,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('@/infrastructure/i18n', () => ({
  i18nService: {
    t: (_key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? _key,
  },
}));

vi.mock('@/infrastructure/api/service-api/ConfigAPI', () => ({
  configAPI: {
    getRuntimeLoggingInfo: mocks.getRuntimeLoggingInfo,
  },
}));

function ExplodingComponent(): JSX.Element {
  throw new TypeError("Cannot read properties of undefined (reading 'filter')");
}

describe('AppErrorBoundary', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mocks.getRuntimeLoggingInfo.mockResolvedValue({
      effectiveLevel: 'debug',
      sessionLogDir: 'C:\\Users\\test\\AppData\\Roaming\\flint\\logs\\20261206T082659',
      webviewLogPath: 'C:\\Users\\test\\AppData\\Roaming\\flint\\logs\\20261206T082659\\webview.log',
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('shows expandable error details, session log paths, and copies full diagnostic report', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    await act(async () => {
      root.render(
        <AppErrorBoundary>
          <ExplodingComponent />
        </AppErrorBoundary>,
      );
      await Promise.resolve();
    });

    expect(consoleErrorSpy).toHaveBeenCalled();
    expect(mocks.logError).toHaveBeenCalledWith(
      '[CRASH] React error boundary caught exception',
      expect.objectContaining({
        error: expect.objectContaining({
          name: 'TypeError',
          message: "Cannot read properties of undefined (reading 'filter')",
        }),
        componentStack: expect.stringContaining('ExplodingComponent'),
      }),
    );

    expect(container.querySelector('[data-testid="app-error-boundary-summary"]')?.textContent)
      .toContain("TypeError: Cannot read properties of undefined (reading 'filter')");
    expect(container.querySelector('[data-testid="app-error-boundary-details"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="app-error-boundary-stack"]')?.textContent)
      .toContain('TypeError');
    expect(container.querySelector('[data-testid="app-error-boundary-component-stack"]')?.textContent)
      .toContain('ExplodingComponent');
    expect(container.querySelector('[data-testid="app-error-boundary-webview-log-path"]')?.textContent)
      .toBe('C:\\Users\\test\\AppData\\Roaming\\flint\\logs\\20261206T082659\\webview.log');
    expect(container.querySelector('[data-testid="app-error-boundary-session-log-dir"]')?.textContent)
      .toBe('C:\\Users\\test\\AppData\\Roaming\\flint\\logs\\20261206T082659');

    const copyBtn = container.querySelector<HTMLButtonElement>('[data-testid="app-error-boundary-copy"]');
    expect(copyBtn).not.toBeNull();

    await act(async () => {
      copyBtn!.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedReport = String(writeText.mock.calls[0][0]);
    expect(copiedReport).toContain("Error: TypeError: Cannot read properties of undefined (reading 'filter')");
    expect(copiedReport).toContain('Component Stack:');
    expect(copiedReport).toContain('ExplodingComponent');
    expect(copiedReport).toContain('webview.log');
    expect(copyBtn?.textContent).toBe('Error Details Copied');
  });

  it('formats a structured error report even when optional fields are absent', () => {
    const report = formatErrorBoundaryReport({
      error: new Error('boom'),
      occurredAt: '2026-12-06T09:55:00.000Z',
    });

    expect(report).toContain('Timestamp: 2026-12-06T09:55:00.000Z');
    expect(report).toContain('Error: Error: boom');
  });
});

/**
 * @vitest-environment jsdom
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { installGlobalErrorHandlers } from './globalErrorHandlers';

describe('installGlobalErrorHandlers', () => {
  let cleanup: (() => void) | null = null;

  afterEach(() => {
    cleanup?.();
    cleanup = null;
    delete (window as unknown as Record<string, unknown>).__openbitfun_white_screen_crash_logged__;
    vi.restoreAllMocks();
  });

  it('logs window error and unhandledrejection immediately without waiting for rAF', () => {
    const logger = { error: vi.fn(), warn: vi.fn() };
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame');

    cleanup = installGlobalErrorHandlers({
      logger,
      allowReinstall: true,
      isRootEmpty: () => false,
    });

    const err = new TypeError("Cannot read properties of undefined (reading 'filter')");
    window.dispatchEvent(new ErrorEvent('error', {
      message: err.message,
      filename: 'http://openbitfun-ui.localhost/assets/ChatPane.js',
      lineno: 102,
      colno: 46212,
      error: err,
    }));

    expect(rafSpy).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      '[CRASH:page-error] Uncaught error',
      expect.objectContaining({
        location: 'window:error',
        message: "Cannot read properties of undefined (reading 'filter')",
        lineno: 102,
        colno: 46212,
      }),
    );

    const rejectionEvent = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejectionEvent, 'reason', { value: new Error('async boom') });
    window.dispatchEvent(rejectionEvent);

    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenLastCalledWith(
      '[CRASH:page-error] Uncaught error',
      expect.objectContaining({
        location: 'window:unhandledrejection',
        message: 'async boom',
      }),
    );
  });

  it('deduplicates repeated identical errors within the dedupe window and reports suppressedCount later', () => {
    let nowMs = 1_000;
    const logger = { error: vi.fn(), warn: vi.fn() };

    cleanup = installGlobalErrorHandlers({
      logger,
      allowReinstall: true,
      dedupeWindowMs: 5_000,
      now: () => nowMs,
      isRootEmpty: () => false,
    });

    const fire = () => {
      window.dispatchEvent(new ErrorEvent('error', {
        message: 'repeated render failure',
        filename: 'app.js',
        lineno: 10,
        colno: 2,
        error: new Error('repeated render failure'),
      }));
    };

    fire();
    nowMs += 500;
    fire();
    nowMs += 500;
    fire();
    expect(logger.error).toHaveBeenCalledTimes(1);

    nowMs += 5_000;
    fire();
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenLastCalledWith(
      '[CRASH:page-error] Uncaught error',
      expect.objectContaining({
        suppressedCount: 2,
      }),
    );
  });

  it('throttles bursts of distinct errors to prevent log flooding', () => {
    let nowMs = 10_000;
    const logger = { error: vi.fn(), warn: vi.fn() };

    cleanup = installGlobalErrorHandlers({
      logger,
      allowReinstall: true,
      maxLogsPerWindow: 3,
      rateWindowMs: 10_000,
      now: () => nowMs,
      isRootEmpty: () => false,
    });

    for (let i = 0; i < 6; i += 1) {
      window.dispatchEvent(new ErrorEvent('error', {
        message: `distinct failure #${i}`,
        filename: 'app.js',
        lineno: i + 1,
        colno: 1,
      }));
    }

    expect(logger.error).toHaveBeenCalledTimes(3);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      '[CRASH:throttled] Suppressing repeated uncaught errors within rate window',
      expect.objectContaining({ maxLogsPerWindow: 3 }),
    );
  });

  it('ignores non-critical image resource errors when root is mounted but captures script failures', () => {
    const logger = { error: vi.fn(), warn: vi.fn() };

    cleanup = installGlobalErrorHandlers({
      logger,
      allowReinstall: true,
      isRootEmpty: () => false,
    });

    const img = document.createElement('img');
    img.src = 'https://example.com/missing.png';
    const imgError = new Event('error');
    Object.defineProperty(imgError, 'target', { value: img });
    window.dispatchEvent(imgError);
    expect(logger.error).not.toHaveBeenCalled();

    const script = document.createElement('script');
    script.src = 'http://openbitfun-ui.localhost/assets/chunk.js';
    const scriptError = new Event('error');
    Object.defineProperty(scriptError, 'target', { value: script });
    window.dispatchEvent(scriptError);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      '[CRASH:page-error] Uncaught error',
      expect.objectContaining({
        location: 'window:resource-error',
        tagName: 'SCRIPT',
      }),
    );
  });

  it('ignores benign ResizeObserver loop notifications when root is mounted', () => {
    const logger = { error: vi.fn(), warn: vi.fn() };

    cleanup = installGlobalErrorHandlers({
      logger,
      allowReinstall: true,
      isRootEmpty: () => false,
    });

    window.dispatchEvent(new ErrorEvent('error', {
      message: 'ResizeObserver loop completed with undelivered notifications.',
      filename: 'flint://app/index.html',
      lineno: 0,
      colno: 0,
      error: null,
    }));
    window.dispatchEvent(new ErrorEvent('error', {
      message: 'ResizeObserver loop limit exceeded',
      filename: 'flint://app/index.html',
      lineno: 0,
      colno: 0,
      error: null,
    }));

    expect(logger.error).not.toHaveBeenCalled();
  });
});

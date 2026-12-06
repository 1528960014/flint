import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from '@openbitfun/ui';
import { createLogger } from '@/shared/utils/logger';
import { i18nService } from '@/infrastructure/i18n';
import { configAPI } from '@/infrastructure/api/service-api/ConfigAPI';
import {
  buildReactCrashLogPayload,
  parseMinifiedReactError,
  safeReactErrorInfo,
} from '@/shared/utils/reactProductionError';

const log = createLogger('AppErrorBoundary');

interface Props {
  children: ReactNode;
}

interface BoundaryLogPaths {
  sessionLogDir?: string;
  webviewLogPath?: string;
}

interface State {
  hasError: boolean;
  error?: Error;
  errorInfo?: ErrorInfo;
  occurredAt?: string;
  copyStatus: 'idle' | 'copied' | 'failed';
  logPaths?: BoundaryLogPaths;
}

function safeTranslate(key: string, fallback: string): string {
  try {
    const value = i18nService.t(key, { defaultValue: fallback });
    if (typeof value === 'string' && value.trim().length > 0 && value !== key) {
      return value;
    }
  } catch {
    // Fallback when i18n failed before the error boundary rendered.
  }
  return fallback;
}

export function formatErrorBoundaryReport(params: {
  error?: Error;
  errorInfo?: unknown;
  occurredAt?: string;
  logPaths?: BoundaryLogPaths;
  locationHref?: string;
}): string {
  const { error, errorInfo, occurredAt, logPaths, locationHref } = params;
  const errorName = error?.name || 'Error';
  const errorMessage = error?.message || 'Unknown error';
  const componentStack = safeReactErrorInfo(errorInfo).componentStack?.trim();
  const reactDiag = parseMinifiedReactError(errorMessage);

  const sections: string[] = [
    `Timestamp: ${occurredAt ?? new Date().toISOString()}`,
    `Error: ${errorName}: ${errorMessage}`,
  ];

  if (reactDiag) {
    sections.push(`React Error #${reactDiag.code}: ${reactDiag.decoderUrl}`);
    if (reactDiag.hint) {
      sections.push(`Hint: ${reactDiag.hint}`);
    }
  }

  if (locationHref) {
    sections.push(`Location: ${locationHref}`);
  }

  if (logPaths?.webviewLogPath) {
    sections.push(`WebView Log: ${logPaths.webviewLogPath}`);
  }
  if (logPaths?.sessionLogDir) {
    sections.push(`Session Log Dir: ${logPaths.sessionLogDir}`);
  }

  if (error?.stack) {
    sections.push('', 'Stack Trace:', error.stack.trim());
  }

  if (componentStack) {
    sections.push('', 'Component Stack:', componentStack);
  }

  return sections.join('\n');
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy execCommand copy.
    }
  }

  if (typeof document !== 'undefined' && document.body) {
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', 'true');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      textarea.style.pointerEvents = 'none';
      document.body.appendChild(textarea);
      textarea.select();
      const copied = typeof document.execCommand === 'function' && document.execCommand('copy');
      textarea.remove();
      return copied;
    } catch {
      return false;
    }
  }

  return false;
}

export class AppErrorBoundary extends Component<Props, State> {
  private unmounted = false;
  private copyResetTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(props: Props) {
    super(props);
    this.state = {
      hasError: false,
      copyStatus: 'idle',
    };
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return {
      hasError: true,
      error,
      occurredAt: new Date().toISOString(),
      copyStatus: 'idle',
    };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    const occurredAt = this.state.occurredAt ?? new Date().toISOString();
    this.setState({ error, errorInfo, occurredAt });
    // Log every boundary capture (do not share a session-wide flag with main.tsx:
    // a second distinct error would otherwise be suppressed).
    log.error(
      '[CRASH] React error boundary caught exception',
      buildReactCrashLogPayload(error, errorInfo)
    );
    void this.loadRuntimeLogPaths();
  }

  componentWillUnmount() {
    this.unmounted = true;
    if (this.copyResetTimer !== null) {
      clearTimeout(this.copyResetTimer);
      this.copyResetTimer = null;
    }
  }

  private async loadRuntimeLogPaths(): Promise<void> {
    try {
      const info = await configAPI.getRuntimeLoggingInfo();
      if (this.unmounted || !info) return;
      const sessionLogDir = typeof info.sessionLogDir === 'string' && info.sessionLogDir.trim()
        ? info.sessionLogDir
        : undefined;
      const webviewLogPath = typeof info.webviewLogPath === 'string' && info.webviewLogPath.trim()
        ? info.webviewLogPath
        : undefined;
      if (sessionLogDir || webviewLogPath) {
        this.setState({
          logPaths: {
            sessionLogDir,
            webviewLogPath,
          },
        });
      }
    } catch {
      // Running outside desktop host or IPC unavailable; keep fallback hint.
    }
  }

  handleReload = () => {
    window.location.reload();
  };

  handleCopyErrorDetails = async () => {
    const report = formatErrorBoundaryReport({
      error: this.state.error,
      errorInfo: this.state.errorInfo,
      occurredAt: this.state.occurredAt,
      logPaths: this.state.logPaths,
      locationHref: typeof window !== 'undefined' ? window.location?.href : undefined,
    });

    const copied = await copyTextWithFallback(report);
    if (this.unmounted) return;

    this.setState({ copyStatus: copied ? 'copied' : 'failed' });
    if (this.copyResetTimer !== null) {
      clearTimeout(this.copyResetTimer);
    }
    this.copyResetTimer = setTimeout(() => {
      if (!this.unmounted) {
        this.setState({ copyStatus: 'idle' });
      }
    }, 2500);
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const title = safeTranslate('errors:boundary.title', 'Application Error');
    const reloadLabel = safeTranslate('errors:boundary.reload', 'Reload');
    const technicalDetails = safeTranslate('errors:boundary.technicalDetails', 'Error Details');
    const unknownError = safeTranslate('errors:boundary.unknown', 'Unknown error');
    const copyLabel = this.state.copyStatus === 'copied'
      ? safeTranslate('errors:boundary.copied', 'Error Details Copied')
      : this.state.copyStatus === 'failed'
        ? safeTranslate('errors:boundary.copyFailed', 'Copy failed — expand details to copy manually')
        : safeTranslate('errors:boundary.copyDetails', 'Copy Error Details');
    const logHintTitle = safeTranslate('errors:boundary.logHintTitle', 'Session Log Location');
    const webviewLogLabel = safeTranslate('errors:boundary.webviewLogLabel', 'WebView Log');
    const sessionLogDirLabel = safeTranslate('errors:boundary.sessionLogDirLabel', 'Log Directory');
    const logFallbackHint = safeTranslate(
      'errors:boundary.logFallbackHint',
      'Full crash stack has been written to webview.log in the current session log directory'
    );
    const errorTypeLabel = safeTranslate('errors:boundary.errorTypeLabel', 'Error');
    const stackLabel = safeTranslate('errors:boundary.stackLabel', 'Stack Trace');
    const componentStackLabel = safeTranslate('errors:boundary.componentStackLabel', 'Component Stack');

    const errorName = this.state.error?.name || 'Error';
    const errorMessage = this.state.error?.message || unknownError;
    const firstLine = errorMessage.split('\n')[0] || unknownError;
    const componentStack = safeReactErrorInfo(this.state.errorInfo).componentStack?.trim();
    const stackText = this.state.error?.stack?.trim() || `${errorName}: ${errorMessage}`;
    const logPaths = this.state.logPaths;

    return (
      <div
        data-testid="app-error-boundary"
        style={{
          height: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'var(--openbitfun-color-surface-workbench)',
          color: 'var(--openbitfun-color-content-primary)',
          padding: 24,
          boxSizing: 'border-box',
          overflow: 'auto',
        }}
      >
        <div style={{ maxWidth: 780, width: '100%' }}>
          <h2
            style={{
              margin: 0,
              fontFamily: 'var(--openbitfun-type-heading-page-font-family)',
              fontSize: 'var(--openbitfun-type-heading-page-font-size)',
              fontWeight: 'var(--openbitfun-type-heading-page-font-weight)',
              lineHeight: 'var(--openbitfun-type-heading-page-line-height)',
              letterSpacing: 'var(--openbitfun-type-heading-page-letter-spacing)',
            }}
          >
            {title}
          </h2>
          <p
            data-testid="app-error-boundary-summary"
            style={{ margin: '12px 0 0', opacity: 0.9, wordBreak: 'break-word' }}
          >
            <strong>{errorName}:</strong> {firstLine}
          </p>

          <div
            style={{
              marginTop: 16,
              display: 'flex',
              flexWrap: 'wrap',
              gap: 8,
              alignItems: 'center',
            }}
          >
            <Button
              variant="primary"
              size="sm"
              onClick={this.handleReload}
              data-testid="app-error-boundary-reload"
            >
              {reloadLabel}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void this.handleCopyErrorDetails()}
              data-testid="app-error-boundary-copy"
            >
              {copyLabel}
            </Button>
          </div>

          <div
            data-testid="app-error-boundary-log-hint"
            style={{
              marginTop: 16,
              padding: '10px 12px',
              background: 'var(--openbitfun-color-surface-panel)',
              color: 'var(--openbitfun-color-content-secondary)',
              borderRadius: 8,
              fontSize: 12,
              lineHeight: 1.5,
              wordBreak: 'break-all',
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>{logHintTitle}</div>
            {logPaths?.webviewLogPath || logPaths?.sessionLogDir ? (
              <>
                {logPaths.webviewLogPath && (
                  <div>
                    <span>{webviewLogLabel}: </span>
                    <code data-testid="app-error-boundary-webview-log-path">{logPaths.webviewLogPath}</code>
                  </div>
                )}
                {logPaths.sessionLogDir && (
                  <div>
                    <span>{sessionLogDirLabel}: </span>
                    <code data-testid="app-error-boundary-session-log-dir">{logPaths.sessionLogDir}</code>
                  </div>
                )}
              </>
            ) : (
              <div>{logFallbackHint}</div>
            )}
          </div>

          <details
            data-testid="app-error-boundary-details"
            style={{ marginTop: 16 }}
          >
            <summary style={{ cursor: 'pointer', userSelect: 'none' }}>
              {technicalDetails}
            </summary>
            <div
              style={{
                marginTop: 12,
                padding: 12,
                background: 'var(--openbitfun-color-surface-panel)',
                color: 'var(--openbitfun-color-content-secondary)',
                borderRadius: 8,
                overflow: 'auto',
                maxHeight: 320,
                fontFamily: 'var(--openbitfun-type-code-sm-font-family)',
                fontSize: 'var(--openbitfun-type-code-sm-font-size)',
                fontWeight: 'var(--openbitfun-type-code-sm-font-weight)',
                lineHeight: 'var(--openbitfun-type-code-sm-line-height)',
              }}
            >
              <div style={{ marginBottom: 8 }}>
                <strong>{errorTypeLabel}:</strong> {errorName}: {errorMessage}
              </div>
              <div style={{ marginBottom: 4, fontWeight: 600 }}>{stackLabel}</div>
              <pre
                data-testid="app-error-boundary-stack"
                style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
              >
                {stackText}
              </pre>
              {componentStack && (
                <>
                  <div style={{ marginTop: 12, marginBottom: 4, fontWeight: 600 }}>
                    {componentStackLabel}
                  </div>
                  <pre
                    data-testid="app-error-boundary-component-stack"
                    style={{ margin: 0, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}
                  >
                    {componentStack}
                  </pre>
                </>
              )}
            </div>
          </details>
        </div>
      </div>
    );
  }
}

export default AppErrorBoundary;

import { Component, type ErrorInfo, type ReactNode } from 'react';
import { ErrorCard, TooltipProvider } from '@/ui';

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('[web-ui-next] Uncaught render error:', error, info.componentStack);
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="flex h-full w-full items-center justify-center bg-canvas p-6">
          <ErrorCard
            title="Flint 界面渲染异常"
            detail={this.state.error.message}
            className="max-w-lg"
          />
        </div>
      );
    }
    return this.props.children;
  }
}

export interface AppProvidersProps {
  children: ReactNode;
}

export function AppProviders({ children }: AppProvidersProps) {
  return (
    <AppErrorBoundary>
      <TooltipProvider delay={300}>{children}</TooltipProvider>
    </AppErrorBoundary>
  );
}

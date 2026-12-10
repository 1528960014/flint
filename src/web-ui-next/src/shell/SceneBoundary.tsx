import { Component, type ReactNode } from 'react';
import { Button, ErrorCard } from '@/ui';

/** A failed lazy import or scene render must not unmount window chrome or the draft guard. */
export class SceneBoundary extends Component<{
  children: ReactNode;
  label: string;
  onDismiss?: () => void;
}, { message: string | null }> {
  override state = { message: null as string | null };

  static getDerivedStateFromError(error: unknown) {
    return { message: error instanceof Error ? error.message : String(error) };
  }

  override render() {
    if (this.state.message === null) return this.props.children;
    return (
      <ErrorCard
        title={this.props.label}
        detail={this.state.message}
        action={this.props.onDismiss && (
          <Button size="sm" variant="secondary" onClick={this.props.onDismiss}>关闭</Button>
        )}
      />
    );
  }
}

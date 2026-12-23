import React, { useEffect } from 'react';
import { ensureDeckAgentSession, registerHostBindings, stopAllDeckPolling } from './host-controller';
import { selectOrderedSlides, useDeckStore } from './store';
import { CommandBar } from './components/CommandBar';
import { ExportModal } from './components/ExportModal';
import { Filmstrip } from './components/Filmstrip';
import { GridView } from './components/GridView';
import { HeroComposer } from './components/HeroComposer';
import { HistoryDrawer } from './components/HistoryDrawer';
import { InspectorSidebar } from './components/InspectorSidebar';
import { OutlineReview } from './components/OutlineReview';
import { PresenterModal } from './components/PresenterModal';
import { SpeakerNotesBar } from './components/SpeakerNotesBar';
import { StageCanvas } from './components/StageCanvas';
import { StatusBar } from './components/StatusBar';
import { TopBar } from './components/TopBar';

interface StudioErrorBoundaryState {
  error: Error | null;
}

export class StudioErrorBoundary extends React.Component<
  { children: React.ReactNode },
  StudioErrorBoundaryState
> {
  state: StudioErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): StudioErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error): void {
    const host = typeof window !== 'undefined' ? (window as any).app : null;
    host?.log?.error?.('PPT Live render crashed', { error: String(error?.message || error) });
  }

  render() {
    if (this.state.error) {
      return (
        <div className="ppt-error-boundary" role="alert">
          <div className="ppt-error-boundary__card">
            <h2>PPT 工作台渲染异常</h2>
            <p>{this.state.error.message || '界面遇到未预期错误，已阻止白屏崩溃。'}</p>
            <div className="ppt-error-boundary__actions">
              <button
                type="button"
                className="ppt-btn ppt-btn--primary"
                onClick={() => this.setState({ error: null })}
              >
                重试渲染
              </button>
              <button
                type="button"
                className="ppt-btn ppt-btn--secondary"
                onClick={() => window.location.reload()}
              >
                重新加载工作台
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const AppContent: React.FC = () => {
  const deck = useDeckStore((s) => s.deck);
  const slides = useDeckStore(selectOrderedSlides);
  const viewMode = useDeckStore((s) => s.viewMode);
  const activeSlideId = useDeckStore((s) => s.activeSlideId);
  const selectedBlockId = useDeckStore((s) => s.selectedBlockId);
  const toast = useDeckStore((s) => s.toast);

  const hydrate = useDeckStore((s) => s.hydrate);
  const clearToast = useDeckStore((s) => s.clearToast);

  useEffect(() => {
    registerHostBindings();
    void hydrate().then(() => {
      void ensureDeckAgentSession().catch(() => null);
    });
    return () => {
      stopAllDeckPolling();
    };
  }, [hydrate]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(clearToast, 3200);
    return () => window.clearTimeout(timer);
  }, [toast, clearToast]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = Boolean(
        target?.isContentEditable
        || target?.tagName === 'INPUT'
        || target?.tagName === 'TEXTAREA'
        || target?.tagName === 'SELECT',
      );
      const state = useDeckStore.getState();

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z' && !typing) {
        e.preventDefault();
        if (e.shiftKey) state.redo();
        else state.undo();
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (activeSlideId) {
          state.openCommandBar(selectedBlockId ? 'block' : 'slide', activeSlideId, selectedBlockId || undefined);
        }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd' && !typing) {
        e.preventDefault();
        if (activeSlideId) state.duplicateSlide(activeSlideId);
        return;
      }

      if (e.key.toLowerCase() === 'g' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
        state.setViewMode(state.viewMode === 'grid' ? 'canvas' : 'grid');
        return;
      }

      if (e.shiftKey && e.key === '!' && !typing) {
        state.resetViewTransform();
        return;
      }

      if (!typing && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && !state.presenterOpen && state.viewMode === 'canvas') {
        const ordered = selectOrderedSlides(state);
        if (!ordered.length) return;
        const idx = ordered.findIndex((s) => s.id === state.activeSlideId);
        const nextIdx = e.key === 'ArrowDown' ? Math.min(ordered.length - 1, idx + 1) : Math.max(0, idx - 1);
        if (ordered[nextIdx]) state.selectSlide(ordered[nextIdx].id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSlideId, selectedBlockId]);

  const showHero = viewMode === 'canvas' && slides.length === 0;

  return (
    <div className="ppt-studio-root" data-density={deck.theme.density || 'standard'}>
      <TopBar />

      <main className="ppt-studio-body">
        <Filmstrip />

        <section className="ppt-studio-center">
          {viewMode === 'outline' ? (
            <OutlineReview />
          ) : viewMode === 'grid' ? (
            <GridView />
          ) : showHero ? (
            <HeroComposer />
          ) : (
            <>
              <StageCanvas />
              <SpeakerNotesBar />
            </>
          )}
        </section>

        <InspectorSidebar />
        <HistoryDrawer />
      </main>

      <StatusBar />
      <CommandBar />
      <PresenterModal />
      <ExportModal />

      {toast && (
        <div className={`ppt-toast is-${toast.tone || 'info'}`} role="status">
          {toast.message}
        </div>
      )}
    </div>
  );
};

export const App: React.FC = () => (
  <StudioErrorBoundary>
    <AppContent />
  </StudioErrorBoundary>
);

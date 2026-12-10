/** Structural port implemented by scenes/terminal/adapters/xtermLazy. The shell
 * passes that module as-is. This island doesn't statically pull in the terminal
 * scene, its workspace store, CSS, or an additional copy of xterm. */
interface Disposable { dispose(): void }
interface Fit extends Disposable { fit(): void }
export interface RemoteXterm extends Disposable {
  readonly cols: number;
  readonly rows: number;
  options: Record<string, unknown>;
  loadAddon(addon: Fit): void;
  open(container: HTMLElement): void;
  write(data: string): void;
  focus(): void;
  onData(receive: (data: string) => void): Disposable;
  onResize(receive: (size: { cols: number; rows: number }) => void): Disposable;
}

export interface RemoteXtermAdapter {
  loadXtermModules(): Promise<{ Terminal: new (options?: Record<string, unknown>) => RemoteXterm; FitAddon: new () => Fit }>;
  buildFlintXtermTheme(): unknown;
}

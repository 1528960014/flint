// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLocalFileDropController, type LocalFileDropController, type LocalFileDropControllerOptions } from './useLocalFileDrop';

const controllers: LocalFileDropController[] = [];
const originalHitTest = document.elementFromPoint;
const hit = vi.fn<(x: number, y: number) => Element | null>();
let target: HTMLElement;

beforeEach(() => {
  target = document.createElement('section');
  target.innerHTML = '<div><span></span></div>';
  document.body.append(target);
  hit.mockReset().mockImplementation((x, y) => x === 20 && y === 20 ? target.querySelector('span') : null);
  document.elementFromPoint = hit;
});
afterEach(() => {
  controllers.splice(0).forEach(controller => controller.dispose());
  target.remove();
  document.elementFromPoint = originalHitTest;
});

function setup(options: Partial<Pick<LocalFileDropControllerOptions, 'getTarget' | 'isEnabled' | 'getScaleFactor'>> = {}) {
  const onDropPaths = vi.fn();
  const onDragOver = vi.fn();
  let now = 1000;
  const getScaleFactor = vi.fn(options.getScaleFactor ?? (async () => 1));
  const controller = createLocalFileDropController({
    getTarget: options.getTarget ?? (() => target),
    getScaleFactor,
    isEnabled: options.isEnabled ?? (() => true),
    onDropPaths,
    onDragOver,
    now: () => now,
  });
  controllers.push(controller);
  return { controller, getScaleFactor, onDropPaths, onDragOver, advance: (ms: number) => { now += ms; } };
}

describe('local file drop controller', () => {
  it('uses enter paths when drop paths are empty', async () => {
    const { controller, onDropPaths } = setup();
    await controller.handle({ type: 'enter', paths: ['/tmp/a'], position: { x: 20, y: 20 } });
    await controller.handle({ type: 'drop', paths: [], position: { x: 20, y: 20 } });
    expect(onDropPaths).toHaveBeenCalledWith(['/tmp/a']);
  });

  it('uses the scale factor when hit testing', async () => {
    const { controller, onDropPaths, getScaleFactor } = setup({ getScaleFactor: async () => 2 });
    await controller.handle({ type: 'drop', paths: ['/tmp/a'], position: { x: 40, y: 40 } });
    expect(onDropPaths).toHaveBeenCalledOnce();
    expect(getScaleFactor).toHaveBeenCalledOnce();
    expect(hit).toHaveBeenCalledExactlyOnceWith(20, 20);
  });

  it('shows hover on entry, clears it outside the pane and after a drop', async () => {
    const { controller, onDragOver } = setup();
    await controller.handle({ type: 'enter', paths: ['/tmp/a'], position: { x: 20, y: 20 } });
    expect(onDragOver).toHaveBeenLastCalledWith(true);
    await controller.handle({ type: 'over', position: { x: 100, y: 100 } });
    expect(onDragOver).toHaveBeenLastCalledWith(false);
    await controller.handle({ type: 'over', position: { x: 20, y: 20 } });
    await controller.handle({ type: 'drop', paths: ['/tmp/a'], position: { x: 20, y: 20 } });
    expect(onDragOver).toHaveBeenLastCalledWith(false);
  });

  it.each(['leave', 'drop'] as const)('does not restore hover when a delayed hit test finishes after %s', async end => {
    let resolveScale!: (scale: number) => void;
    const scale = new Promise<number>(resolve => { resolveScale = resolve; });
    const { controller, onDragOver } = setup({ getScaleFactor: () => scale });
    const entering = controller.handle({ type: 'enter', paths: ['/tmp/a'], position: { x: 20, y: 20 } });
    if (end === 'leave') await controller.handle({ type: 'leave' });
    else await controller.handle({ type: 'drop', paths: [], position: { x: 40, y: 40 }, clientPosition: { x: 20, y: 20 } });
    resolveScale(1);
    await entering;
    expect(onDragOver).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('takes Electron client coordinates synchronously without consulting the scale', async () => {
    const { controller, onDropPaths, getScaleFactor } = setup();
    const handling = controller.handle({
      type: 'drop', paths: ['/tmp/a'], position: { x: 80, y: 80 }, clientPosition: { x: 20, y: 20 },
    });
    expect(onDropPaths).toHaveBeenCalledExactlyOnceWith(['/tmp/a']);
    expect(getScaleFactor).not.toHaveBeenCalled();
    await handling;
  });

  it.each(['inert', 'data-openbitfun-overlay-host', 'data-openbitfun-overlay-layer'])(
    'rejects a release under %s and consumes its cached paths', async attribute => {
      const { controller, onDragOver, onDropPaths } = setup();
      const position = { x: 20, y: 20 };
      await controller.handle({ type: 'enter', paths: ['/tmp/a'], position });
      expect(onDragOver).toHaveBeenLastCalledWith(true);
      const wrapper = target.firstElementChild!;
      wrapper.setAttribute(attribute, '');
      await controller.handle({ type: 'drop', paths: [], position });
      expect(onDragOver).toHaveBeenLastCalledWith(false);
      wrapper.removeAttribute(attribute);
      await controller.handle({ type: 'drop', paths: [], position });
      expect(onDropPaths).not.toHaveBeenCalled();
    },
  );

  it('a delayed release cannot consume paths or clear hover from the next drag', async () => {
    const { controller, getScaleFactor, onDropPaths, onDragOver } = setup();
    const position = { x: 20, y: 20 };
    await controller.handle({ type: 'enter', paths: ['/old'], position });
    let finish!: (factor: number) => void;
    getScaleFactor.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const pending = controller.handle({ type: 'drop', paths: [], position });
    await controller.handle({ type: 'leave' });
    await controller.handle({ type: 'enter', paths: ['/new'], position });
    finish(1);
    await pending;
    expect(onDropPaths).not.toHaveBeenCalled();
    expect(onDragOver).toHaveBeenLastCalledWith(true);
    await controller.handle({ type: 'drop', paths: [], position });
    expect(onDropPaths).toHaveBeenCalledExactlyOnceWith(['/new']);
  });

  it('consults live nested refs even before their listener runs, until disabled or disposed', async () => {
    const outer = setup();
    let inner: HTMLElement | null = null;
    let enabled = true;
    const nested = setup({ getTarget: () => inner, isEnabled: () => enabled });
    const over = { type: 'over' as const, position: { x: 20, y: 20 } };
    inner = target.firstElementChild as HTMLElement;
    await outer.controller.handle(over);
    expect(outer.onDragOver).toHaveBeenLastCalledWith(false);
    enabled = false;
    await outer.controller.handle(over);
    expect(outer.onDragOver).toHaveBeenLastCalledWith(true);
    enabled = true;
    await nested.controller.handle(over);
    expect(nested.onDragOver).toHaveBeenLastCalledWith(true);
    nested.controller.dispose();
    await outer.controller.handle(over);
    expect(outer.onDragOver).toHaveBeenLastCalledWith(true);
  });

  it('clears hover state on leave', async () => {
    const { controller, onDragOver } = setup();
    await controller.handle({ type: 'over', position: { x: 20, y: 20 } });
    await controller.handle({ type: 'leave' });
    expect(onDragOver).toHaveBeenLastCalledWith(false);
  });

  it('deduplicates repeated drops for 500ms', async () => {
    const { controller, onDropPaths, advance } = setup();
    const payload = { type: 'drop' as const, paths: ['/tmp/a'], position: { x: 20, y: 20 } };
    await controller.handle(payload);
    advance(400);
    await controller.handle(payload);
    expect(onDropPaths).toHaveBeenCalledOnce();
    advance(101);
    await controller.handle(payload);
    expect(onDropPaths).toHaveBeenCalledTimes(2);
  });

  it('ignores misses and disabled drops', async () => {
    const miss = setup();
    await miss.controller.handle({ type: 'over', position: { x: 20, y: 20 } });
    await miss.controller.handle({ type: 'drop', paths: ['/tmp/a'], position: { x: 100, y: 100 } });
    expect(miss.onDropPaths).not.toHaveBeenCalled();

    const disabled = setup({ isEnabled: () => false });
    await disabled.controller.handle({ type: 'drop', paths: ['/tmp/a'], position: { x: 20, y: 20 } });
    expect(disabled.onDropPaths).not.toHaveBeenCalled();
  });

  it.each(['replaced', 'disabled', 'disposed'])('rejects an in-flight release if its target is %s', async reason => {
    let current = target;
    let enabled = true;
    let finish!: (factor: number) => void;
    const { controller, onDropPaths } = setup({
      getTarget: () => current, isEnabled: () => enabled,
      getScaleFactor: () => new Promise(resolve => { finish = resolve; }),
    });
    const pending = controller.handle({ type: 'drop', paths: ['/tmp/a'], position: { x: 20, y: 20 } });
    if (reason === 'replaced') current = target.querySelector('span')!;
    if (reason === 'disabled') enabled = false;
    if (reason === 'disposed') controller.dispose();
    finish(1);
    await pending;
    expect(onDropPaths).not.toHaveBeenCalled();
  });

  it('stops handling after dispose', async () => {
    const { controller, onDropPaths, onDragOver } = setup();
    controller.dispose();
    await controller.handle({ type: 'drop', paths: ['/tmp/a'], position: { x: 20, y: 20 } });
    expect(onDropPaths).not.toHaveBeenCalled();
    expect(onDragOver).toHaveBeenCalledWith(false);
  });
});

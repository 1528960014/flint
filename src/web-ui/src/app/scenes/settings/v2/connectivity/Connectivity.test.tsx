// @vitest-environment jsdom
import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { compose, type Route } from '../../catalog/pagesComposer';
import { useRowFocus } from '../useRowFocus';
import Connectivity from './Connectivity';

const services = vi.hoisted(() => ({
  listSavedConnections: vi.fn(), weixinStatus: vi.fn(), getStatus: vi.fn(),
  onWeixinStatusChanged: vi.fn(), onStatusChanged: vi.fn(), stopWeixin: vi.fn(), stopMobile: vi.fn(),
}));
vi.mock('@/features/ssh-remote/sshApi', () => ({ sshApi: services }));
vi.mock('@/infrastructure/api/service-api/RemoteConnectAPI', () => ({ remoteConnectAPI: services }));
vi.mock('@/infrastructure/api/service-api/MobileGatewayAPI', () => ({ mobileGatewayAPI: services }));
vi.mock('@/infrastructure/peer-device/deviceSurface', () => {
  const scope = { epoch: 1, isCurrent: () => true };
  return { getActiveSurfaceScope: () => scope, onSurfaceActivated: () => () => undefined };
});
vi.mock('@/infrastructure/i18n', () => ({
  useI18n: () => ({ t: (key: string) => key, i18n: { language: 'en-US' } }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ i18n: { language: 'en-US' } }) }));
vi.mock('@openbitfun/ui', () => ({ Tooltip: () => null }));
vi.mock('./ProxySection', () => ({ ProxySection: () => <div data-proxy /> }));
vi.mock('./SshSection', () => ({ SshSection: () => <div data-panel="ssh" /> }));
vi.mock('./MobileSection', () => ({ MobileSection: () => <div data-panel="mobile" /> }));
vi.mock('../../pages/application/WeixinConnectSection', () => ({
  default: () => <div data-panel="weixin" />,
}));

describe('Connectivity routing', () => {
  let host: HTMLDivElement;
  let root: Root;
  const open = vi.fn();
  const drill = (id: string) => host.querySelector<HTMLButtonElement>(`[data-drill="conn.${id}"]`)!;
  const render = (subPage?: string) => act(async () => root.render(<Connectivity open={open} subPage={subPage} />));

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.clearAllMocks();
    services.listSavedConnections.mockResolvedValue([{ id: 'dev' }, { id: 'prod' }]);
    services.weixinStatus.mockResolvedValue({ has_credentials: false });
    services.getStatus.mockResolvedValue({ state: 'unavailable' });
    services.onWeixinStatusChanged.mockReturnValue(services.stopWeixin);
    services.onStatusChanged.mockReturnValue(services.stopMobile);
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it.each(['weixin', 'ssh'] as const)('opens the same %s panel and row anchor from the hub and legacy link', async id => {
    const route = compose(id === 'weixin'
      ? { pageId: 'application.remote', sectionId: 'weixin' }
      : { pageId: 'application.remote' });
    expect(route).toEqual({ page: 'connectivity', subPage: id, rowId: `conn.${id}` });
    await render(compose({ pageId: 'application.network' }).subPage);
    expect(host.querySelector('[data-proxy]')).not.toBeNull();
    expect(host.querySelector('[data-panel]')).toBeNull();
    act(() => drill(id).click());
    expect(open.mock.calls).toEqual([[route.subPage]]);
    await render(route.subPage);
    expect(host.querySelector(`[data-setting-row="${route.rowId}"]`)).toBeNull();
    expect(host.querySelector(`.sv-embedded [data-panel="${id}"]`)).not.toBeNull();
    expect(host.querySelectorAll('[data-panel]')).toHaveLength(1);
    expect(host.querySelector('[data-proxy], [data-drill]')).toBeNull();
    expect(services.stopWeixin).toHaveBeenCalledOnce();
    expect(services.stopMobile).toHaveBeenCalledOnce();
  });

  it('never flashes on ordinary drill navigation and restricts flash: true to compact rows', async () => {
    function Harness({ route, navId }: { route: Route & { flash?: boolean }; navId: number }) {
      const ref = useRef<HTMLDivElement>(null);
      useRowFocus(ref, route, navId, true);
      return (
        <div ref={ref}>
          <button type="button" className="sv-row sv-drill" data-setting-row="conn.proxyEnabled" data-drill="conn.proxyEnabled">
            Proxy
          </button>
          <div className="sv-sheet" data-settings-v2-subpage="weixin" data-setting-row="conn.weixin">
            Whole subpage
          </div>
          <div className="tall-panel" data-setting-row="conn.tall">
            Tall element
          </div>
        </div>
      );
    }

    await act(async () => root.render(<Harness route={{ page: 'connectivity', rowId: 'conn.proxyEnabled' }} navId={1} />));
    expect(host.querySelector('[data-sv-flash]')).toBeNull();

    await act(async () => root.render(<Harness route={{ page: 'connectivity', rowId: 'conn.proxyEnabled', flash: true }} navId={2} />));
    expect(host.querySelector('[data-setting-row="conn.proxyEnabled"]')?.getAttribute('data-sv-flash')).toBe('true');

    await act(async () => root.render(<Harness route={{ page: 'connectivity', rowId: 'conn.weixin', flash: true }} navId={3} />));
    expect(host.querySelector('[data-sv-flash]')).toBeNull();

    const tall = host.querySelector<HTMLElement>('.tall-panel')!;
    const spy = vi.spyOn(tall, 'getBoundingClientRect').mockReturnValue({
      width: 400, height: 420, top: 0, left: 0, right: 400, bottom: 420, x: 0, y: 0, toJSON: () => ({}),
    });
    await act(async () => root.render(<Harness route={{ page: 'connectivity', rowId: 'conn.tall', flash: true }} navId={4} />));
    expect(host.querySelector('[data-sv-flash]')).toBeNull();
    spy.mockRestore();
  });

  it('keeps live Weixin status over a late snapshot and shows the SSH count despite a missing mobile bridge', async () => {
    let resolve!: (status: { has_credentials: boolean }) => void;
    services.weixinStatus.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    services.getStatus.mockRejectedValueOnce(new Error('missing bridge'));
    await render();
    expect(drill('ssh').textContent).toContain('2');
    expect(drill('mobile').textContent).not.toContain('badgeDisabled');
    const update = services.onWeixinStatusChanged.mock.calls[0][0];
    act(() => update({ has_credentials: true, requires_login: true, connected: true, active_assistant_name: 'Live' }));
    await act(async () => resolve({ has_credentials: false }));
    expect(drill('weixin').textContent).toContain('Live');
    expect(drill('weixin').textContent).toContain('remoteDevices.weixin.badgeRelogin');
    expect(drill('weixin').textContent).not.toContain('badgeDisconnected');
  });
});

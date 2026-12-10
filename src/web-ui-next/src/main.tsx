import '@/tokens/tailwind.css';
import { getDesktopSurfaceRole } from '@/daemon-sdk/domains/desktop-surfaces/desktopCards';

// Resolve the role before evaluating the main SDK, skin or subscriptions.
const container = document.getElementById('root');
if (container) {
  const role = getDesktopSurfaceRole();
  const query = new URLSearchParams(location.search);
  const standaloneDev = import.meta.env.DEV && window.top === window &&
    !('__FLINT_DESKTOP_HOST__' in window) && !query.has('cardId') && !query.has('openbitfunWindow');
  const entry = role.kind === 'desktop-card' ? import('./app/mountCard')
    : role.kind === 'main' || standaloneDev ? import('./app/mountMain') : null;
  if (!entry) container.textContent = '窗口身份未通过验证，无法打开工作台。';
  else void entry.then(m => m.mount(container)).catch(error => {
    container.setAttribute('role', 'alert');
    container.textContent = '窗口加载失败，请重新打开。';
    console.error('[web-ui-next] Window mount failed', error);
  });
}

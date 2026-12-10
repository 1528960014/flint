import { act } from 'react';
import { expect, it } from 'vitest';
import { mount } from '@/ui/primitives/__tests__/harness';
import { CapabilityStrip } from './CapabilityStrip';

it('shows only current verified capabilities to assistive tech across reconnects and policy changes', async () => {
  const strip = (online: boolean) => <CapabilityStrip connected={online} filesReady={online}
    ptyReady={false} forwardingReady={false} />;
  const { render, host } = await mount(strip(false));
  const labels = () => Array.from(host.querySelectorAll('dd [data-slot="badge-label"]'))
    .filter(el => !el.closest('[aria-hidden="true"],[inert]')).map(el => el.textContent);
  expect(labels()).toEqual(Array(4).fill('未验证'));
  await render(strip(true));
  expect(labels()).toEqual(['已就绪', '已就绪', '未验证', '未验证']);
  try {
    await act(async () => { document.documentElement.dataset.flintReducedMotion = 'reduce'; });
    await render(strip(false));
    expect(labels()).toEqual(Array(4).fill('未验证'));
    expect(host.querySelectorAll('[aria-live="polite"]')).toHaveLength(1);
  } finally { await act(async () => { delete document.documentElement.dataset.flintReducedMotion; }); }
});

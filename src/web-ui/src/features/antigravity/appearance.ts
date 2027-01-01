import type { AppearanceSurfaceDescriptor } from '@/infrastructure/appearance';

export const antigravityAccountsAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'antigravity-accounts',
  parts: [{ id: 'root' }],
};

export const antigravityAccountSwitcherAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'antigravity-account-switcher',
  parts: [
    { id: 'root' },
    { id: 'trigger' },
    { id: 'popover' },
    { id: 'list' },
  ],
};

export const antigravityInlineAccountPillAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'antigravity-inline-account-pill',
  parts: [{ id: 'root' }],
};

export const antigravityAuthRecoveryAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'antigravity-auth-recovery',
  parts: [{ id: 'root' }],
};

export const antigravitySignInAppearanceDescriptor: AppearanceSurfaceDescriptor = {
  id: 'antigravity-sign-in',
  parts: [{ id: 'root' }],
};

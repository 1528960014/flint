import { describe, expect, it } from 'vitest';
import profileEn from './en-US/scenes/profile.json';
import runtimeEn from './en-US/settings/runtime.json';
import modelsEn from './en-US/settings/models.json';
import applicationEn from './en-US/settings/application.json';
import flowChatEn from './en-US/flow-chat.json';
import profileZh from './zh-CN/scenes/profile.json';
import runtimeZh from './zh-CN/settings/runtime.json';
import modelsZh from './zh-CN/settings/models.json';
import applicationZh from './zh-CN/settings/application.json';
import flowChatZh from './zh-CN/flow-chat.json';

const keys = {
  profile: [
    'chief.actions.startChat',
    'chief.actions.editIdentity',
    'chief.actions.searchFailed',
    'settings.rows.permission.globalRedirect',
    'settings.actions.configure',
    'settings.rows.memoryMaintenance.globalHint',
    'settings.status.enabled',
    'settings.status.disabled',
  ],
  runtime: [
    'executionAdvanced.summary',
  ],
  models: [
    'proxyMovedHint',
    'openNetworkProxyPage',
    'mediaMovedHint',
    'openMediaVoicePage',
    'actions.retry',
  ],
  application: [
    'updates.autoCheck.label',
    'updates.autoCheck.description',
  ],
  flowChat: [
    'modelSelector.back',
  ],
} as const;

const bundles = {
  'en-US': { profile: profileEn, runtime: runtimeEn, models: modelsEn, application: applicationEn, flowChat: flowChatEn },
  'zh-CN': { profile: profileZh, runtime: runtimeZh, models: modelsZh, application: applicationZh, flowChat: flowChatZh },
};

describe.each(Object.entries(bundles))('%s scene translations', (_locale, bundle) => {
  for (const ns of Object.keys(keys) as (keyof typeof keys)[]) {
    it.each(keys[ns].map(key => [key]))(ns + ':%s has its own translation', key => {
      expect(bundle[ns]).toHaveProperty(key, expect.stringMatching(/\S/));
    });
  }
});

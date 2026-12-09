// Offline paint/interaction fixture. Only model discovery and persistence are simulated.
import { memo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@openbitfun/ui/styles.css';
import '@openbitfun/design-tokens/tokens.css';
import '@openbitfun/theme-openbitfun/default.css';
import '../../src/app/styles/index.scss';
import '../../src/flow_chat/components/ChatInput.scss';
import { Icon } from '@openbitfun/ui';
import { ChatComposer, ChatComposerActionButton } from '@openbitfun/ui/flow-chat';
import { i18nAPI } from '@/infrastructure/api/service-api/I18nAPI';
import { I18nProvider, i18nService } from '@/infrastructure/i18n';
import { OpenBitFunDesignSystemProvider } from '@/infrastructure/design-system';
import { appearanceRuntime, buildBuiltinAppearance, builtinAppearancePalettes } from '@/infrastructure/appearance';
import { ModelSelector, type ExternalModelSelection } from '@/flow_chat/components/ModelSelector';
import { ComposerEffortSurface } from '@/flow_chat/components/composer/ComposerEffortSurface';

const query = new URLSearchParams(location.search);
const theme = query.get('theme') ?? 'flint-paper';
const lang = query.get('lang') === 'en' ? 'en-US' : 'zh-CN';
const expanded = query.has('expanded');
const levels = query.has('seven') ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : ['low', 'medium', 'high', 'max'];
const model = 'Standard · Local chat';
const fixture = Object.assign(window, { effortWrites: [] as (string | null)[], editorRenders: 0 });
i18nAPI.getCurrentLanguage = async () => lang;
const reasoningCatalog: ExternalModelSelection['reasoningCatalog'] = {
  version: 1, default_models: {}, models: [{ id: model, reasoning: { status: 'known',
    presets: levels.map((id, order) => ({
      id, order, label: id, source: 'adapter_fallback', actions: [{ type: 'effort', value: id }],
    })),
  } }],
};
const Draft = memo(function Draft() {
  fixture.editorRenders++;
  return <div className="draft" role="textbox" aria-label={lang === 'en-US' ? 'Message' : '消息'}
    contentEditable suppressContentEditableWarning>{lang === 'en-US' ? 'Compare these two approaches.' : '请比较这两种方案。'}</div>;
});
function Fixture() {
  const [selected, setSelected] = useState<string | undefined>('medium');
  const selection: ExternalModelSelection = {
    models: [model], selectedModelId: model, providerLabel: 'Local', reasoningCatalog,
    selectedReasoningPreset: selected, onSelect: () => {},
    onSelectReasoningPreset: async next => { fixture.effortWrites.push(next); setSelected(next ?? undefined); },
  };
  return <I18nProvider><OpenBitFunDesignSystemProvider><main className="openbitfun-chat-input">
    <ComposerEffortSurface className="openbitfun-chat-input__box" data-openbitfun-component="chat-input" data-openbitfun-part="box">
      <ChatComposer className="openbitfun-chat-input__composer" layout={expanded ? 'expanded' : 'compact'} endActions={
        <div className="openbitfun-chat-input__actions-right">
          <div className="openbitfun-chat-input__model-action"><ModelSelector currentMode="Standard" externalSelection={selection}
            reasoningTriggerPresentation="label" dropdownPlacement={expanded ? 'bottom' : 'top'} /></div>
          <span className="openbitfun-chat-input__send-action" data-openbitfun-action="send"><ChatComposerActionButton
            className="openbitfun-chat-input__send-button" aria-label={lang === 'en-US' ? 'Send' : '发送'}
            icon={<Icon name="arrow-up" size="lg" />} variant="primary" /></span>
        </div>
      }><Draft /></ChatComposer>
    </ComposerEffortSurface>
  </main></OpenBitFunDesignSystemProvider></I18nProvider>;
}
async function mount() {
  await i18nService.initialize();
  await appearanceRuntime.initialize(buildBuiltinAppearance(builtinAppearancePalettes.find(p => p.id === theme)!));
  document.documentElement.lang = lang;
  document.documentElement.dir = query.has('rtl') ? 'rtl' : 'ltr';
  document.documentElement.toggleAttribute('data-expanded', expanded);
  createRoot(document.getElementById('root')!).render(<Fixture />);
}
void mount();

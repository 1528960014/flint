import assert from 'node:assert/strict';
export const desktop = { width: 1440, height: 900 };
const narrow = { width: 600, height: 760 };
const visible = (p, selector) => p.locator(selector).first().waitFor({ state: 'visible' });
const click = (p, selector) => p.locator(selector).click();
const home = p => visible(p, '[data-scene="home"] .home-footer');
const sidebar = '[aria-controls="flint-sidebar"]';
const skin = '[data-skin-id="flint-paper"]';
const searchInput = '[data-slot="command-input"]';
const openChat = async p => {
  await p.getByRole('button', { name: '预览与思考 · 样例', exact: true }).click();
  await visible(p, '[data-thinking-row] button');
};

export const shellScenes = [
  {
    id: 'home-sidebar', title: '个人概览 · 折叠侧栏与账本范围', setup: home,
    steps: '桌面折叠 → 展开侧栏 → 选择 7 天；确认选中与空账本已渲染。',
    async drive(p) {
      await click(p, sidebar); await visible(p, sidebar + '[aria-expanded="false"]');
      await click(p, sidebar); await visible(p, sidebar + '[aria-expanded="true"]');
      await click(p, '[data-range="7"]'); await visible(p, '[data-range="7"][aria-pressed="true"]');
      await home(p);
    },
  }, {
    id: 'scene-chat', title: '场景导航 · 对话空态', setup: home,
    steps: '从 Home 点击场景导航进入对话，验证真实对话欢迎页与活动行。',
    async drive(p) {
      await click(p, '[data-scene-nav="chat"]'); await visible(p, '[data-slot="chat-welcome"]');
      await visible(p, '[data-scene-nav="chat"][aria-current="page"]');
    },
  }, {
    id: 'command', title: '命令面板 · 过滤与键盘选择', setup: home,
    steps: 'Ctrl+K 唤起命令栏 → 键入 settings → ↓；验证搜索项与活动后代。',
    async drive(p) {
      await p.keyboard.press('Control+k');
      await visible(p, searchInput + ':focus');
      await p.locator(searchInput).pressSequentially('settings');
      await p.keyboard.press('ArrowDown');
      await visible(p, searchInput + '[aria-activedescendant]');
      assert.equal(await p.locator(searchInput).inputValue(), 'settings');
      assert.ok(await p.locator('[data-slot="command-item"]').count() > 0);
    },
  }, {
    id: 'settings', title: '设置 · 标签切换与皮肤预览', setup: home,
    steps: '打开设置 → 快捷键 → 外观与皮肤 → Paper 临时预览（不保存）。',
    async drive(p) {
      await p.getByRole('button', { name: '打开设置' }).click();
      await p.getByRole('tab', { name: '快捷键' }).click();
      await p.getByRole('tab', { name: '外观与皮肤' }).click();
      await click(p, skin); await visible(p, skin + '[aria-pressed="true"]');
    },
  }, {
    id: 'compact-sheet', title: '窄窗 · 导航抽屉', viewport: narrow, setup: home,
    steps: '600px 壳层打开导航 Sheet → Esc 收起 → 重开，确认对话入口在抽屉内。',
    async drive(p) {
      const nav = '[data-slot="sheet-content"] [data-scene-nav="chat"]';
      await click(p, sidebar); await visible(p, nav);
      await p.keyboard.press('Escape'); await p.locator(nav).waitFor({ state: 'hidden' });
      await click(p, sidebar); await visible(p, nav);
    },
  }, {
    id: 'chat-thought', title: '会话 · 思考折叠与草稿', dataset: 'transcript',
    setup: home, steps: '打开合成会话 → 展开思考 → 在真实编辑器键入 draft；不发送。',
    async drive(p) {
      await openChat(p);
      await click(p, '[data-thinking-row] button');
      await visible(p, '[data-thinking-row] button[aria-expanded="true"]');
      const input = p.getByRole('textbox', { name: '消息草稿' });
      await input.click(); await input.pressSequentially('draft');
      assert.equal(await input.inputValue(), 'draft');
    },
  }, {
    id: 'readonly-preview', title: '工作台 · 只读预览', dataset: 'transcript',
    async setup(p) { await home(p); await openChat(p); },
    steps: '从真实 Markdown 链接打开右槽 → 关闭 → 重开；核对内存文档第一行。',
    async drive(p) {
      const link = p.getByRole('button', { name: '只读预览', exact: true });
      const line = p.locator('[data-pane-id="secondary"] [data-line="1"]');
      await link.click(); await line.waitFor();
      await p.getByRole('button', { name: '关闭右侧预览槽位' }).click();
      await line.waitFor({ state: 'hidden' });
      await link.click(); await line.waitFor();
      assert.match(await line.innerText(), /内存中的测试文档/);
    },
  },
];

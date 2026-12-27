import { settingsCopy } from '../../pages/shared/settingsCopy';

/** Temporary en-US / zh-CN / zh-TW copy for the appearance namespace. */
export function appearanceCopy(language: string | undefined) {
  return {
    layout: settingsCopy(language, 'Layout and motion', '布局与动效', '版面配置與動效'),
    personalize: settingsCopy(language, 'Personalization', '个性化', '個人化'),
    sidebar: settingsCopy(language, 'Pin pages and change their order', '固定页面并调整顺序', '釘選頁面並調整順序'),
    characters: settingsCopy(language, 'Visual skins and character avatar packs', '视觉皮肤包与角色头像体系', '視覺外觀套件與角色頭像套件'),
    skinsAndPacksTitle: settingsCopy(language, 'Visual skins & character packs', '视觉皮肤与角色包', '視覺外觀與角色套件'),
    skinsAndPacksDesc: settingsCopy(language, 'Import custom skin packs and pick default avatar sets for assistants and subagents.', '导入自定义视觉皮肤包，并分别设置助手与子智能体的默认角色头像体系。', '匯入自訂視覺外觀套件，並分別設定助理與子代理的預設角色頭像套件。'),
    cards: settingsCopy(language, 'Show cards and pin them to the desktop', '显示卡片并固定到桌面', '顯示卡片並釘選到桌面'),
    packs: settingsCopy(language, 'Character packs', '角色体系', '角色套件'),
    packsHint: settingsCopy(language, 'Choose defaults independently. You can reuse any character.', '分别设置默认头像，同一角色可重复使用。', '分別設定預設頭像，同一角色可重複使用。'),
    assistant: settingsCopy(language, 'Default assistant avatars', '助手默认角色体系', '助理預設角色套件'),
    assistantHint: settingsCopy(language, 'For new assistants and those without a custom avatar.', '用于新建或未指定头像的助手。', '用於新建或未指定頭像的助理。'),
    subagent: settingsCopy(language, 'Default subagent avatars', '子智能体默认角色体系', '子代理預設角色套件'),
    subagentHint: settingsCopy(language, 'For cards and chats. You can override individual cards.', '用于卡片和聊天，单张卡片可单独换角。', '用於卡片與聊天，單張卡片可單獨更換角色。'),
    import: settingsCopy(language, 'Import character pack (.zip)', '导入角色包 (.zip)', '匯入角色套件 (.zip)'),
    imported: settingsCopy(language, 'Imported', '已导入', '已匯入'),
    removed: settingsCopy(language, 'Removed', '已移除', '已移除'),
    importError: settingsCopy(language, 'Could not import the character pack.', '导入角色包失败。', '匯入角色套件失敗。'),
    removeError: settingsCopy(language, 'Could not remove the character pack.', '移除角色包失败。', '移除角色套件失敗。'),
    characterCount: (count: number) => settingsCopy(language, `${count} ${count === 1 ? 'character' : 'characters'}`, `${count} 个角色`, `${count} 個角色`),
  };
}

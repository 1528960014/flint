import { daemonSdk } from '@/daemon-sdk';
import { configPreference as field, optionalConfig, yesNo, type Preference } from './preferences';
const choices=(...values:string[])=>values.map(v=>[v,v] as const);
const numberField=(path:string,label:string,fallback:number,min:number,max:number):Preference=>({
  id:path,label,read:async signal=>String(await optionalConfig(path,fallback,signal)),
  validate:value=>{if(!/^\d+$/.test(value)||!Number.isSafeInteger(+value)||+value<min||+value>max)throw Error(label+'：范围 '+min+'–'+max);},
  save:async value=>{await daemonSdk.config.set({path,value:+value});},
});
export const parityFields: Record<string, readonly Preference[]> = {
  'ai.execution':[numberField('ai.max_rounds','最大推理轮次',128,1,500),numberField('ai.max_turn_tokens','单回合Token上限',20000000,1000000,100000000)],
  'ai.session':[field('app.flow_chat.show_permission_mode_control','在会话显示权限模式控件',true,yesNo)],
  'ai.memory':[field('memories.generate_memories','生成记忆',true,yesNo),field('memories.use_memories','使用记忆',true,yesNo)],
  'development.editor':[numberField('editor.font_size','编辑器字号',14,8,48),numberField('editor.tab_size','Tab宽度',4,1,16),
    field('editor.word_wrap','自动换行','off',choices('off','on','wordWrapColumn','bounded')),field('editor.insert_spaces','使用空格缩进',true,yesNo)],
  'development.terminal':[numberField('terminal.font_size','终端字号',14,8,48),field('terminal.font_family','终端字体',''),
    field('terminal.cursor_blink','光标闪烁',true,yesNo),field('terminal.cursor_style','光标样式','block',choices('block','underline','bar')),
    numberField('terminal.scrollback','滚动缓冲行数',10000,100,100000)],
  'development.workspace':[field('workspace.encoding','文件编码','utf-8',choices('utf-8','utf-16le','gbk')),
    field('workspace.line_ending','换行符','auto',choices('auto','lf','crlf')),field('workspace.trim_trailing_whitespace','去除行尾空格',false,yesNo),
    field('workspace.insert_final_newline','写入末尾换行',true,yesNo)],
  'tools.web-search':[field('ai.web_search.provider','搜索服务','exa_search_api',choices('exa_search_api','tavily','deepseek','keenable','openbitfun_search_http'))],
  'tools.automation':[field('app.hooks.enabled','允许用户Hook',true,yesNo),field('app.hooks.project_hooks_enabled','允许项目Hook',false,yesNo,
    '项目Hook可在主机运行，只对信任的项目启用。')],
  'data.diagnostics':[field('app.logging.level','日志等级','info',choices('trace','debug','info','warn','error','off')),
    field('app.logging.flow_chat_diagnostics','记录对话诊断',false,yesNo)],
};

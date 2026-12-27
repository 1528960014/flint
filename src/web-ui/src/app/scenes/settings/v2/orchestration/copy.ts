import { settingsCopy } from '../../pages/shared/settingsCopy';

/** Temporary tri-locale copy for Settings v2 Orchestration. */
export function orchestrationCopy(language: string | undefined) {
  const s = (en: string, cn: string, tw: string) => settingsCopy(language, en, cn, tw);
  return {
    pageHint: s('Chief coordinator, turn budget and subagent concurrency', 'Chief 总控、推理轮次预算与子代理并发', 'Chief 總控、推理輪次預算與子代理並行'),
    chiefGroup: s('Super-Agent Chief', 'Super-Agent Chief 总控', 'Super-Agent Chief 總控'),
    chiefIncomplete: s('Chief configuration returned by this host is incomplete and cannot be edited here.', '当前宿主返回的 Chief 配置字段不完整，暂不支持在此编辑。', '目前主機回傳的 Chief 設定欄位不完整，暫不支援在此編輯。'),
    patrolNow: s('Patrol now', '立即巡检', '立即巡檢'),
    patrolDone: (count: number) => s(`Patrol finished · ${count} alert(s)`, `巡检完成 · 发现 ${count} 条提醒`, `巡檢完成 · 發現 ${count} 則提醒`),
    patrolFailed: s('Proactive patrol failed', '主动巡检执行失败', '主動巡檢執行失敗'),
    engine: s('Chief engine', 'Chief 执行引擎', 'Chief 執行引擎'),
    model: s('Chief model', 'Chief 默认模型', 'Chief 預設模型'),
    followPrimary: s('Follow primary model', '跟随主力默认模型', '跟隨主力預設模型'),
    proactive: s('Proactive patrol', '主动巡检', '主動巡檢'),
    proactiveDesc: s('Periodically checks write conflicts, stalled workers and pending approvals', '定期检测跨助理写冲突、停滞 Worker 与待汇总审批', '定期偵測跨助理寫入衝突、停滯 Worker 與待彙整核准'),
    maxWorkers: s('Max concurrent write workers', '并发写 Worker 上限', '並行寫入 Worker 上限'),
    maxWorkersHint: s('1–32 · Enter or blur to save, Esc to undo', '1–32 · 回车或失焦保存，Esc 撤销', '1–32 · 按 Enter 或移開焦點儲存，Esc 復原'),
    maxRetries: s('Max retry rounds', '失败最大重试轮次', '失敗最大重試輪次'),
    maxRetriesHint: s('0–5 · Enter or blur to save, Esc to undo', '0–5 · 回车或失焦保存，Esc 撤销', '0–5 · 按 Enter 或移開焦點儲存，Esc 復原'),
    cooldown: s('Patrol cooldown (s)', '巡检冷却时间（秒）', '巡檢冷卻時間（秒）'),
    cooldownHint: s('≥ 30 s · Enter or blur to save, Esc to undo', '≥ 30 秒 · 回车或失焦保存，Esc 撤销', '≥ 30 秒 · 按 Enter 或移開焦點儲存，Esc 復原'),
    budgetGroup: s('Execution budget', '单任务执行预算', '單任務執行預算'),
    maxRounds: s('Max reasoning rounds', '最大推理轮次', '最大推理輪次'),
    maxRoundsDesc: s('Pause and return control after reaching limit (1–500, new sessions)', '达到上限后暂停并交还控制权（1–500，新会话生效）', '達到上限後暫停並交還控制權（1–500，新工作階段生效）'),
    subagentsGroup: s('Subagents', '子代理', '子代理'),
    maxConcurrency: s('Max concurrent subagents', '子代理最大并发', '子代理最大並行數'),
    maxConcurrencyDesc: s('Per session limit (1–16, default 4, restart to apply)', '单会话并行上限（1–16，默认 4，重启生效）', '單工作階段並行上限（1–16，預設 4，重啟生效）'),
    clampedNote: (raw: number, cap: number) => s(`Stored value ${raw} exceeds cap; effective limit is ${cap}.`, `已保存值 ${raw} 超过上限，当前按 ${cap} 生效。`, `已儲存值 ${raw} 超過上限，目前依 ${cap} 生效。`),
    subagentModelsTitle: s('Subagent model assignments', '配置子代理模型分配', '設定子代理模型指派'),
    subagentModelsDesc: s('Override policy and jump to agent workspace profiles', '模型覆盖策略与跳转智能体工作台', '模型覆寫策略與前往代理工作區'),
    openAgentsScene: s('Open Agents workbench', '打开智能体工作台', '開啟代理工作區'),
    open: s('Open', '打开', '開啟'),
    saveFailed: s('Could not save setting', '保存失败', '儲存失敗'),
    deltaNote: s('Edits apply per row without overwriting unrelated fields.', '每行独立提交增量字段，不会覆盖隐藏参数。', '每列獨立提交增量欄位，不會覆寫隱藏參數。'),
  };
}

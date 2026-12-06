import React, { useState } from 'react';
import { AlertTriangle, Check, Clock, Info, Loader2, X } from 'lucide-react';
import type { DictationIssue, VoiceDictationController } from './useVoiceDictation';

interface VoiceCorrectionNoticeProps {
  dictation: VoiceDictationController;
}

const ISSUE_MESSAGES: Record<DictationIssue, { text: string; tone: 'info' | 'warn' | 'error'; action?: 'settings' }> = {
  permission: {
    text: '未获得麦克风访问权限，请在系统隐私设置中允许 Flint 使用麦克风',
    tone: 'error',
  },
  noDevice: {
    text: '未检测到可用的麦克风设备',
    tone: 'warn',
  },
  deviceBusy: {
    text: '麦克风正被其他应用占用，请稍后重试',
    tone: 'warn',
  },
  unavailable: {
    text: '当前运行环境不支持麦克风录音',
    tone: 'warn',
  },
  interrupted: {
    text: '录音意外中断，麦克风连接可能已断开',
    tone: 'warn',
  },
  notReady: {
    text: '语音模型尚未准备就绪，请先下载本地模型或配置云端 API',
    tone: 'warn',
    action: 'settings',
  },
  invalidAudio: {
    text: '音频格式无效，请重新录音',
    tone: 'warn',
  },
  unknownProvider: {
    text: '当前配置的语音识别模型不可用，请在设置中重新选择',
    tone: 'warn',
    action: 'settings',
  },
  failed: {
    text: '语音识别失败，请检查模型状态或网络连接后重试',
    tone: 'error',
  },
  noSpeech: {
    text: '未检测到有效人声，请靠近麦克风再试一次',
    tone: 'info',
  },
  tooShort: {
    text: '说话时间过短，已忽略本次录音',
    tone: 'info',
  },
};

export const VoiceCorrectionNotice: React.FC<VoiceCorrectionNoticeProps> = ({ dictation }) => {
  const [panelOpen, setPanelOpen] = useState(false);
  const { issue, correctionNotice } = dictation;

  if (!issue && !correctionNotice) {
    return null;
  }

  return (
    <div
      className="flint-voice-float"
      data-testid="chat-input-voice-notice"
      onMouseDown={(event) => event.preventDefault()}
    >
      {correctionNotice && correctionNotice.kind === 'changes' && panelOpen ? (
        <div className="flint-voice-corr-panel" role="dialog" aria-label="AI 术语纠错详情">
          <div className="flint-voice-corr-panel__head">
            <span>
              AI 术语纠错
              {correctionNotice.modelName ? ` · ${correctionNotice.modelName}` : ''}
              {correctionNotice.elapsedMs ? ` (${(correctionNotice.elapsedMs / 1000).toFixed(2)}s)` : ''}
            </span>
            <span>
              {correctionNotice.changes.filter(c => !c.reverted).length} 处改动
            </span>
          </div>

          <ul className="flint-voice-corr-list">
            {correctionNotice.changes.map((change, idx) => (
              <li
                key={`${change.from}-${change.to}-${idx}`}
                className={`flint-voice-corr-item ${change.reverted ? 'flint-voice-corr-item--reverted' : ''}`}
              >
                <div className="flint-voice-corr-item__diff">
                  <div className="flint-voice-corr-item__line">
                    <span className="flint-voice-corr-item__from">{change.from}</span>
                    <span className="flint-voice-corr-item__arrow">→</span>
                    <span className="flint-voice-corr-item__to">{change.to}</span>
                  </div>
                  <div className="flint-voice-corr-item__meta">
                    {change.inVocabulary ? '命中个人词库' : '按发音推断 · 可加入词库'}
                  </div>
                </div>
                <div className="flint-voice-corr-item__actions">
                  {!change.inVocabulary && !change.reverted ? (
                    <button
                      type="button"
                      className="flint-voice-chip-btn"
                      onClick={() => void dictation.addChangeToVocabulary(idx)}
                    >
                      + 词库
                    </button>
                  ) : null}
                  {!change.reverted ? (
                    <button
                      type="button"
                      className="flint-voice-chip-btn flint-voice-chip-btn--ghost"
                      onClick={() => dictation.revertChange(idx)}
                    >
                      撤销
                    </button>
                  ) : (
                    <span className="flint-voice-corr-item__meta">已撤销</span>
                  )}
                </div>
              </li>
            ))}
          </ul>

          <div className="flint-voice-corr-panel__foot">
            <button
              type="button"
              className="flint-voice-chip-btn flint-voice-chip-btn--ghost"
              onClick={() => {
                setPanelOpen(false);
                dictation.openSettings();
              }}
            >
              打开语音设置
            </button>
            <button
              type="button"
              className="flint-voice-chip-btn"
              onClick={() => {
                setPanelOpen(false);
                dictation.revertAllChanges();
              }}
            >
              全部还原原文
            </button>
          </div>
        </div>
      ) : null}

      {issue ? (() => {
        const meta = ISSUE_MESSAGES[issue];
        return (
          <div className="flint-voice-pill" role="status">
            <span className={`flint-voice-pill__icon flint-voice-pill__icon--${meta.tone}`}>
              {meta.tone === 'info' ? (
                <Info size={13} strokeWidth={1.9} aria-hidden="true" />
              ) : (
                <AlertTriangle size={13} strokeWidth={1.9} aria-hidden="true" />
              )}
            </span>
            <span className="flint-voice-pill__text">{meta.text}</span>
            {meta.action === 'settings' ? (
              <button
                type="button"
                className="flint-voice-chip-btn flint-voice-chip-btn--primary"
                onClick={() => {
                  dictation.dismissIssue();
                  dictation.openSettings();
                }}
              >
                去设置
              </button>
            ) : null}
            <button
              type="button"
              className="flint-voice-pill__close"
              aria-label="关闭提示"
              onClick={dictation.dismissIssue}
            >
              <X size={13} strokeWidth={1.9} aria-hidden="true" />
            </button>
          </div>
        );
      })() : null}

      {!issue && correctionNotice ? (
        <div className="flint-voice-pill" role="status">
          <span
            className={`flint-voice-pill__icon ${
              correctionNotice.kind === 'changes'
                ? 'flint-voice-pill__icon--ok'
                : correctionNotice.kind === 'retrying'
                  ? 'flint-voice-pill__icon--info'
                  : 'flint-voice-pill__icon--warn'
            }`}
          >
            {correctionNotice.kind === 'changes' ? (
              <Check size={13} strokeWidth={2.2} aria-hidden="true" />
            ) : correctionNotice.kind === 'retrying' ? (
              <Loader2 size={13} className="flint-voice-spin" aria-hidden="true" />
            ) : (
              <Clock size={13} strokeWidth={1.9} aria-hidden="true" />
            )}
          </span>

          <span className="flint-voice-pill__text">
            {correctionNotice.kind === 'changes'
              ? `已修正 ${correctionNotice.changes.filter(c => !c.reverted).length} 处技术术语`
              : correctionNotice.kind === 'retrying'
                ? '正在重新纠错…'
                : correctionNotice.kind === 'timeout'
                  ? 'AI 纠错超过 3 秒，已先填入原文'
                  : 'AI 纠错未完成，已填入识别原文'}
          </span>

          {correctionNotice.kind === 'changes' ? (
            <>
              <button
                type="button"
                className="flint-voice-chip-btn"
                aria-expanded={panelOpen}
                onClick={() => setPanelOpen(open => !open)}
              >
                {panelOpen ? '收起' : '查看'}
              </button>
              <button
                type="button"
                className="flint-voice-chip-btn flint-voice-chip-btn--ghost"
                onClick={() => {
                  setPanelOpen(false);
                  dictation.revertAllChanges();
                }}
              >
                还原原文
              </button>
            </>
          ) : correctionNotice.kind !== 'retrying' ? (
            <button
              type="button"
              className="flint-voice-chip-btn"
              onClick={() => void dictation.retryCorrection()}
            >
              重试纠错
            </button>
          ) : null}

          <button
            type="button"
            className="flint-voice-pill__close"
            aria-label="关闭提示"
            onClick={() => {
              setPanelOpen(false);
              dictation.dismissNotice();
            }}
          >
            <X size={13} strokeWidth={1.9} aria-hidden="true" />
          </button>
        </div>
      ) : null}
    </div>
  );
};

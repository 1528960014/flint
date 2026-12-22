import React, { useState } from 'react';
import { submitInstruction } from '../host-controller';
import { useDeckStore } from '../store';
import { IconClose, IconSparkles } from './Icons';

const BLOCK_PRESETS = [
  '改写得更犀利有力',
  '精简 25% 字数，保留核心结论',
  '扩写为更具体的论据与数字',
  '转换为 3 条结构化短句',
  '为这个视觉槽位生成贴合主题配色的 AI 配图',
];

const SLIDE_PRESETS = [
  '换一种更有层次感的智能版式',
  '信息过密，帮我提炼并优化留白',
  '补充演讲者备注（约 120 字口语化讲稿）',
  '把核心论点改造成更具说服力的图表页',
];

export const CommandBar: React.FC = () => {
  const commandBar = useDeckStore((s) => s.commandBar);
  const busy = useDeckStore((s) => s.busy);
  const closeCommandBar = useDeckStore((s) => s.closeCommandBar);
  const [prompt, setPrompt] = useState('');

  if (!commandBar.open) return null;

  const isBlock = commandBar.scope === 'block' && Boolean(commandBar.blockId);
  const presets = isBlock ? BLOCK_PRESETS : SLIDE_PRESETS;

  const handleSubmit = (text: string) => {
    const cleaned = text.trim();
    if (!cleaned || !commandBar.slideId) return;
    closeCommandBar();
    setPrompt('');
    void submitInstruction(cleaned, `${isBlock ? '改写块' : '改写当前页'}：${cleaned}`, undefined, {
      mode: isBlock ? 'revise_block' : 'revise_slide',
      slideId: commandBar.slideId,
      blockId: isBlock ? commandBar.blockId : undefined,
    });
  };

  return (
    <div className="ppt-modal-backdrop" onClick={closeCommandBar}>
      <div className="ppt-cmd-bar" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="AI 指令条">
        <div className="ppt-cmd-bar__head">
          <span className="ppt-cmd-bar__badge">
            <IconSparkles size={12} />
            <span>{isBlock ? '原地改写选中块' : '原地改写当前页'}</span>
          </span>
          <button type="button" className="ppt-icon-btn" onClick={closeCommandBar} aria-label="关闭">
            <IconClose />
          </button>
        </div>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            handleSubmit(prompt);
          }}
        >
          <input
            autoFocus
            className="ppt-cmd-bar__input"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={isBlock ? '输入对该块的改写或配图指令，回车执行…' : '输入对当前页的排版、文案或讲稿指令，回车执行…'}
          />
        </form>

        <div className="ppt-cmd-bar__presets">
          {presets.map((preset) => (
            <button
              key={preset}
              type="button"
              disabled={busy}
              className="ppt-cmd-preset"
              onClick={() => handleSubmit(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
};

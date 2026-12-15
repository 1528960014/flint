import { Sparkles } from 'lucide-react';

export function ChatWelcome({ hasSession = false }: { hasSession?: boolean }) {
  return <div data-slot="chat-welcome" className="mx-auto grid max-w-lg justify-items-center gap-3 px-6 py-8 text-center">
    <span aria-hidden className="mb-1 grid size-11 place-items-center rounded-2xl bg-accent/10 text-accent ring-[length:var(--flint-hairline)] ring-inset ring-accent/20">
      <Sparkles size={20} strokeWidth={1.75} />
    </span>
    <p className="font-mono text-meta tracking-[.16em] text-text-muted">FLINT / CHAT</p>
    <h1 className="text-balance text-2xl/8 font-semibold tracking-tight text-text">
      {hasSession ? '开始新对话' : '请选择或新建一个对话'}
    </h1>
    <p className="max-w-sm text-pretty text-body text-text-muted">
      {hasSession ? '输入问题，粘贴代码，或引用工作区里的文件。' : '从侧栏打开已有会话，或新建对话与 Flint 协作。'}
    </p>
  </div>;
}

import { Sparkles } from 'lucide-react';

export function ChatWelcome({ hasSession = false }: { hasSession?: boolean }) {
  return <div data-slot="chat-welcome" className="mx-auto grid max-w-lg justify-items-center gap-3 px-4 text-center">
    <Sparkles aria-hidden size={24} strokeWidth={1.75} className="mb-1 text-accent" />
    <p className="font-mono text-[0.6875rem]/4 tracking-[.16em] text-text-muted">FLINT / CHAT</p>
    <h1 className="text-balance text-2xl/8 font-semibold tracking-tight text-text">
      {hasSession ? '开始新对话' : '请选择或新建一个对话'}
    </h1>
    <p className="max-w-sm text-pretty text-sm/6 text-text-muted">
      {hasSession ? '输入问题，粘贴代码，或引用工作区里的文件。' : '从侧栏打开已有会话，或新建对话与 Flint 协作。'}
    </p>
  </div>;
}

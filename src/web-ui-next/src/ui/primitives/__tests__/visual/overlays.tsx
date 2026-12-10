import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import '@/tokens/tailwind.css';
import { BUILTIN_SKINS } from '@/tokens/skin/builtinSkins';
import { projectSkinToDocument } from '@/tokens/skin/skinProjector';
import { Button, Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger,
  HoverCard, HoverCardContent, HoverCardTrigger, Menu, MenuContent, MenuItem, MenuTrigger,
  Popover, PopoverContent, PopoverTrigger, ToastProvider, ToastViewport, Tooltip, TooltipProvider, type ToastNotice } from '@/ui';

function Layers() {
  return <section className="flex flex-wrap items-start gap-4">
    <Dialog><DialogTrigger render={<Button />}>查看详情</DialogTrigger>
      <DialogContent className="space-y-4 p-5"><DialogTitle>工作区详情</DialogTitle>
        <Menu><MenuTrigger render={<Button />}>操作</MenuTrigger><MenuContent>
          <MenuItem>复制标题</MenuItem><MenuItem>查看来源</MenuItem></MenuContent></Menu>
        <DialogClose render={<Button />}>返回</DialogClose>
      </DialogContent></Dialog>
    <Popover><PopoverTrigger render={<Button />}>筛选</PopoverTrigger>
      <PopoverContent side="top">仅显示未归档的会话</PopoverContent></Popover>
    <HoverCard><HoverCardTrigger href="#profile">助理资料</HoverCardTrigger>
      <HoverCardContent>工作区助理 · 在线</HoverCardContent></HoverCard>
    <Tooltip content="检查网络连接"><Button>连接状态</Button></Tooltip>
  </section>;
}

function Notices() {
  const [notices, setNotices] = useState<ToastNotice[]>([]);
  return <form className="mt-8 grid gap-3" onSubmit={e => {
    e.preventDefault();
    setNotices(['一', '二', '三'].map(id => ({ id, title: '已保存 · ' + id, timeoutMs: 0 })));
  }}>
    <label>草稿<input className="mx-2 rounded border border-border p-1" /></label>
    <Button type="submit">
      显示三条通知</Button>
    <ToastProvider notices={notices} onDismiss={id => setNotices(prior => prior.filter(n => n.id !== id))}>
      <ToastViewport label="操作通知" closeLabel="关闭通知" /></ToastProvider>
  </form>;
}
export function Fixture() {
  return <TooltipProvider><main className="min-h-screen bg-canvas p-5 text-text">
    <h1 className="mb-4 font-semibold">弹层与通知</h1><Layers /><Notices />
  </main></TooltipProvider>;
}
projectSkinToDocument(BUILTIN_SKINS['flint-paper']!, 'light');
createRoot(document.getElementById('root')!).render(<StrictMode><Fixture /></StrictMode>);

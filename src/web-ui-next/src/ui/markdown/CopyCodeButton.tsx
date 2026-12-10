import { Check, Copy } from 'lucide-react';
import { Button } from '../primitives/Button';
import { useCopyFeedback } from './useCopyFeedback';
import './markdownMotion.css';

export function CopyCodeButton({ source, label = '复制' }: { source: string; label?: string }) {
  const { status, copy } = useCopyFeedback(source);
  const Icon = status === 'copied' ? Check : Copy;
  return <Button variant="ghost" size="sm" onClick={copy} className="h-6 shrink-0 text-[11px]"
    data-copy-result={status}>
    <Icon aria-hidden className="size-3" />
    <span aria-live="polite">{status === 'copied' ? '已复制' : status === 'failed' ? '复制失败' : label}</span>
  </Button>;
}

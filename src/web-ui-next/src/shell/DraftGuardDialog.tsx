import { useEffect } from 'react';
import { answerDraftGuard, useDraftGuardPrompt } from '@/domains/draftGuard';
import { AlertDialogCancel, AlertDialogAction, Button, AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from '@/ui';

/** Mount once, outside the scene being closed/switched. */
export function DraftGuardDialog() {
  const prompt = useDraftGuardPrompt(s => s.prompt);
  useEffect(() => () => {
    const current = useDraftGuardPrompt.getState().prompt;
    if (current) void answerDraftGuard(current.id, 'cancel');
  }, []);

  if (!prompt) return null;
  const answer = (choice: 'cancel' | 'save' | 'discard') => void answerDraftGuard(prompt.id, choice);
  return (
    <AlertDialog open onOpenChange={open => { if (!open) answer('cancel'); }} busy={prompt.busy}>
      <AlertDialogContent className="max-w-md p-5">
        <AlertDialogTitle>有未保存的编辑</AlertDialogTitle>
        <AlertDialogDescription className="mt-2">离开前，要保存以下文件的更改吗？</AlertDialogDescription>
        <ul className="my-4 max-h-48 overflow-auto rounded-lg border-[length:var(--flint-hairline)] border-border bg-surface p-3 text-xs">
          {prompt.paths.map(path => <li key={path} className="break-all font-mono">{path}</li>)}
        </ul>
        <div className="flex justify-end gap-2" aria-busy={prompt.busy}>
          <AlertDialogCancel render={<Button size="sm" />}>继续编辑</AlertDialogCancel>
          <AlertDialogAction size="sm" closeOnSuccess={false} onConfirm={() => answer('discard')}>放弃更改</AlertDialogAction>
          <Button size="sm" variant="primary" disabled={prompt.busy} onClick={() => answer('save')}>保存并继续</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

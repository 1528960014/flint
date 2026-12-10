import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogTitle, AlertDialogTrigger, Button } from '@/ui/primitives';
export interface ConfirmActionProps {
  title: string; detail: string; action: () => void | Promise<void>; disabled?: boolean;
}
export function ConfirmAction({ title, detail, action, disabled }: ConfirmActionProps) {
  return <AlertDialog><AlertDialogTrigger disabled={disabled} render={<Button size="sm" />}>{title}</AlertDialogTrigger>
    <AlertDialogContent><AlertDialogTitle>{title}</AlertDialogTitle><AlertDialogDescription>{detail}</AlertDialogDescription>
      <div className="flex justify-end gap-2"><AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction onConfirm={action}>{title}</AlertDialogAction></div></AlertDialogContent></AlertDialog>;
}

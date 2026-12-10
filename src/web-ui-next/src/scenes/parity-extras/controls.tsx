import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle,
  AlertDialogTrigger, Button } from '@/ui';

export function Confirm({label,detail,run,disabled=false}:{label:string;detail:string;run:()=>Promise<void>;disabled?:boolean}) {
  return <AlertDialog><AlertDialogTrigger render={<Button size="sm" variant="secondary" disabled={disabled}/>}>{label}</AlertDialogTrigger>
    <AlertDialogContent className="space-y-3 p-4"><AlertDialogTitle>{label}？</AlertDialogTitle>
      <AlertDialogDescription>{detail}</AlertDialogDescription><div className="flex justify-end gap-2">
      <AlertDialogCancel>取消</AlertDialogCancel><AlertDialogAction onConfirm={run}>确认</AlertDialogAction></div>
    </AlertDialogContent></AlertDialog>;
}

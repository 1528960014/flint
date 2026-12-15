import { Button } from '@/ui';

/** One isolated surface per opened runner. Hiding the Sparks tab is not a second launch. */
export function SparkRunner({id,name,onClose}:{id:string;name:string;onClose:()=>void}) {
  if(!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id))return <p role="alert">无效的Spark标识</p>;
  return <section data-slot="spark-runner" className="grid gap-2"><header className="flex items-center justify-between">
    <h3>{name}</h3><Button size="sm" onClick={onClose}>释放运行视图</Button></header>
    <iframe title={name} src={'spark://'+id+'.localhost/?surface=stage'} sandbox="allow-scripts" referrerPolicy="no-referrer"
      className="h-80 w-full rounded-xl border-[length:var(--flint-hairline)] border-border bg-canvas" /></section>;
}

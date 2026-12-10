import { SKIN_ROLES, SKIN_ROLE_CSS_VARS, type SkinColors } from '@/tokens/skin/skinRoles';

export type VisualPalette = SkinColors & {dark:boolean; reduced:boolean; font:string; revision:string};
export function readVisualPalette(): VisualPalette {
  const root=document.documentElement, css=getComputedStyle(root);
  const entries=SKIN_ROLES.map(role=>[role,css.getPropertyValue(SKIN_ROLE_CSS_VARS[role]).trim()]);
  const dark=root.dataset.colorScheme==='dark', font=getComputedStyle(document.body??root).fontFamily || 'system-ui, sans-serif';
  const reduced=root.dataset.flintReducedMotion==='reduce' || globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches===true;
  return {...Object.fromEntries(entries),dark,reduced,font,revision:JSON.stringify([root.dataset.flintSkin,dark,reduced,font,entries])} as VisualPalette;
}

/** Translate presentation aliases only. No skin CSS, images, or arbitrary host
 * custom properties cross the trust boundary. Both scriptless and live viewers
 * need the same palette; importing this module must NOT load the guest runtime. */
export function guestVariables(p:VisualPalette):Record<string,string>{
  const colors=[p.accent,p.success,p.warning,p.info,p.danger,p.textMuted];
  return {...Object.fromEntries(SKIN_ROLES.map(role=>[SKIN_ROLE_CSS_VARS[role],p[role]])),
    'color-scheme':p.dark?'dark':'light','--flint-motion-preference':p.reduced?'reduce':'no-preference','--font-sans':p.font,
    '--background':p.canvas,'--foreground':p.text,'--card':p.surface,'--card-foreground':p.text,
    '--popover':p.surfaceElevated,'--popover-foreground':p.text,'--primary':p.accent,'--primary-foreground':p.accentForeground,
    '--secondary':p.surface,'--secondary-foreground':p.text,'--muted':p.surface,'--muted-foreground':p.textMuted,
    '--accent':p.accent,'--accent-foreground':p.accentForeground,'--destructive':p.danger,'--border':p.border,
    '--input':p.borderStrong,'--ring':p.accent,'--blue':p.info,'--green':p.success,'--red':p.danger,'--orange':p.warning,'--yellow':p.warning,'--purple':p.accent,
    ...Object.fromEntries(Array.from({length:12},(_,i)=>['--viz-series-'+(i+1),colors[i%colors.length]!]))};
}
const staticMotion='animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important';
export const guestMotionCss='@media(prefers-reduced-motion:reduce){*,*::before,*::after{'+staticMotion+'}}'+
  ':root[data-flint-reduced-motion=reduce] *, :root[data-flint-reduced-motion=reduce] *::before, :root[data-flint-reduced-motion=reduce] *::after{'+staticMotion+'}';
export function guestBaseCss(p:VisualPalette){
  const vars=Object.entries(guestVariables(p)).filter(([,v])=>v && !/[<>{};]/.test(v)).map(([k,v])=>k+':'+v).join(';');
  return ':root{'+vars+'}body{color:var(--foreground);background:var(--background);font:14px var(--font-sans,system-ui)}'+guestMotionCss;
}

import { cn } from './cn';

/** Base UI also accepts a function of the live part state. Don't feed that
 * function to clsx: doing so silently drops the caller's classes. */
export function partClass<State>(base: string, extra?: string | ((state: State) => string | undefined)) {
  return typeof extra === 'function' ? (state: State) => cn(base, extra(state)) : cn(base, extra);
}

export const popup = 'max-h-[var(--available-height)] max-w-[var(--available-width)] overflow-auto rounded-xl border-[length:var(--flint-hairline)] border-border bg-surface-elevated text-text shadow-popup outline-none animate-[flint-popover-enter_var(--flint-duration-fast)_var(--flint-ease-snappy)]';
export const menuPopup = cn(popup, 'min-w-[168px] p-1');
export const menuRow = 'flint-focus-inset flex cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm text-text select-none data-[highlighted]:bg-selection data-[highlighted]:font-medium data-[disabled]:pointer-events-none data-[disabled]:text-text-muted data-[disabled]:cursor-not-allowed';
export const divider = 'my-1 h-[var(--flint-hairline)] bg-border';
// The glow is decorative; flint-focus still paints a solid keyboard outline
// even in forced colours or on the very first frame of a border transition.
export const field = 'flint-focus data-[pointer-focus]:outline-none min-w-0 w-full max-w-full rounded-lg border-[length:var(--flint-hairline)] border-control-edge bg-field px-3 text-sm text-text placeholder:text-text-muted transition-[background-color,border-color,box-shadow] duration-[var(--flint-duration-fast)] enabled:hover:border-control-hover enabled:focus:border-accent/60 enabled:focus:ring-2 enabled:focus:ring-accent/25 aria-invalid:border-danger aria-invalid:enabled:hover:border-danger aria-invalid:enabled:focus:border-danger disabled:pointer-events-none disabled:bg-surface disabled:text-text-muted';

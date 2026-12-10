import type { ComponentPropsWithRef } from 'react';
import { cn } from './cn';

export interface TableProps extends ComponentPropsWithRef<'table'> {
  density?: 'compact' | 'comfortable';
  stickyHeader?: boolean;
  viewportClassName?: string;
  viewportProps?: Omit<ComponentPropsWithRef<'div'>, 'children' | 'className'>;
}
export function Table({ density = 'compact', stickyHeader = false, className, viewportClassName, viewportProps, ...props }: TableProps) {
  return <div data-slot="table-viewport" {...viewportProps} className={cn('flint-focus-inset relative min-w-0 max-w-full overflow-auto overscroll-x-contain', viewportClassName)}>
    <table data-slot="table" data-density={density} className={cn(
      'w-full caption-bottom border-separate border-spacing-0 text-start text-sm text-text',
      density === 'compact' ? '[&_tr]:h-8' : '[&_tr]:h-10',
      stickyHeader && '[&_thead_th]:sticky [&_thead_th]:top-0 [&_thead_th]:z-10 [&_thead_th]:bg-surface',
      className,
    )} {...props} />
  </div>;
}

export type TableCaptionProps = ComponentPropsWithRef<'caption'>;
export function TableCaption({ className, ...props }: TableCaptionProps) {
  return <caption data-slot="table-caption" className={cn('[overflow-wrap:anywhere] py-2 text-start text-xs text-text-muted', className)} {...props} />;
}

export type TableHeaderProps = ComponentPropsWithRef<'thead'>;
export function TableHeader({ className, ...props }: TableHeaderProps) {
  return <thead data-slot="table-header" className={cn('bg-surface', className)} {...props} />;
}

export type TableBodyProps = ComponentPropsWithRef<'tbody'>;
export function TableBody({ className, ...props }: TableBodyProps) {
  return <tbody data-slot="table-body" className={cn('align-middle', className)} {...props} />;
}

export type TableFooterProps = ComponentPropsWithRef<'tfoot'>;
export function TableFooter({ className, ...props }: TableFooterProps) {
  return <tfoot data-slot="table-footer" className={cn('bg-surface font-medium', className)} {...props} />;
}

export type TableRowProps = ComponentPropsWithRef<'tr'>;
export function TableRow({ className, ...props }: TableRowProps) {
  return <tr data-slot="table-row" className={cn('align-middle hover:bg-hover', className)} {...props} />;
}

export interface TableHeadProps extends ComponentPropsWithRef<'th'> { sort?: 'ascending' | 'descending' }
export function TableHead({ scope = 'col', sort, className, ...props }: TableHeadProps) {
  return <th data-slot="table-head" scope={scope} aria-sort={sort} className={cn(
    'border-b-[length:var(--flint-hairline)] border-border px-3 text-start text-xs font-semibold text-text-muted', className,
  )} {...props} />;
}

export type TableCellProps = ComponentPropsWithRef<'td'>;
export function TableCell({ className, ...props }: TableCellProps) {
  return <td data-slot="table-cell" className={cn('border-b-[length:var(--flint-hairline)] border-border px-3 tabular-nums', className)} {...props} />;
}

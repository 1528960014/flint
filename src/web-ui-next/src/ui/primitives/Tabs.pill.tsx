import type { HTMLProps } from '@base-ui/react/types';
import { useRender } from '@base-ui/react/use-render';
import { Children, createContext, createElement, isValidElement, useContext, type ReactElement } from 'react';
import { cn } from './cn';
import { SpringPill, type SpringPillProps } from '../motion/LayoutRecipes';

type Pill = Omit<SpringPillProps, 'layoutId'>;
export const SelectionScope = createContext<{ id: string; multiple?: boolean; pill?: Pill } | null>(null);

function CustomFace({ dom, render }: { dom: HTMLProps; render: useRender.RenderProp }) {
  return useRender({ defaultTagName: 'button', render, props: { ...dom } });
}

export function useSelectionRender<S>(selected: (state: S) => boolean,
  delegate?: ReactElement | ((props: HTMLProps, state: S) => ReactElement), value?: string) {
  const scope = useContext(SelectionScope);
  return (dom: HTMLProps, state: S) => {
    const active = selected(state);
    // A toolbar may already provide its own selection decoration.
    const customPill = active && Children.toArray(dom.children).some(child => isValidElement(child) && child.type === SpringPill);
    if (scope && active && !customPill) {
      dom = { ...dom, children: <><SpringPill data-slot={scope.pill ? 'sliding-pill' : 'spring-pill'} {...scope.pill}
        className={cn('bg-pill shadow-control', scope.pill?.className)}
        layoutId={scope.multiple ? scope.id + ':' + value : scope.id} />{dom.children}</> };
    }
    // Base has already composed every native prop/ref. Only custom delegates
    // need another composition boundary; don't run one on each inactive tab.
    if (!delegate) return createElement('button', { type: 'button', ...dom });
    return <CustomFace dom={dom} render={typeof delegate === 'function' ? p => delegate(p, state) : delegate} />;
  };
}

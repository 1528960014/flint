import { createContext } from 'react';
export type Inspect = (itemId:string,turnId:string,trigger:HTMLElement)=>void;
export const InspectMessage = createContext<Inspect|null>(null);

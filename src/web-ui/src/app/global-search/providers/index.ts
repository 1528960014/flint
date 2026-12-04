import type { GlobalSearchProvider } from '../types';
import { actionSearchProvider } from './actionSearchProvider';
import { entitySearchProvider } from './entitySearchProvider';
import { fileSearchProvider } from './fileSearchProvider';
import { interactiveCapabilitySearchProvider } from './interactiveCapabilitySearchProvider';
import { memorySearchProvider } from './memorySearchProvider';
import { orchestrationItemSearchProvider } from './orchestrationItemSearchProvider';
import { sessionContentSearchProvider } from './sessionContentSearchProvider';
import { sparkSearchProvider } from './sparkSearchProvider';
import { themeSearchProvider } from './themeSearchProvider';

export const GLOBAL_SEARCH_PROVIDERS: readonly GlobalSearchProvider[] = [
  actionSearchProvider,
  entitySearchProvider,
  interactiveCapabilitySearchProvider,
  orchestrationItemSearchProvider,
  sessionContentSearchProvider,
  sparkSearchProvider,
  memorySearchProvider,
  themeSearchProvider,
  fileSearchProvider,
];

export {
  actionSearchProvider,
  entitySearchProvider,
  fileSearchProvider,
  interactiveCapabilitySearchProvider,
  orchestrationItemSearchProvider,
  sessionContentSearchProvider,
  themeSearchProvider,
};

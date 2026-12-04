import App from '../App';
import { WorkspaceProvider } from '@/infrastructure/contexts/WorkspaceProvider';
import { MiniAppPresence } from '@/app/scenes/sparks/MiniAppPresence';
import { MiniAppAgentSurface } from '@/app/scenes/sparks/agent/MiniAppAgentSurface';

/** Loaded only by the workbench window, never by the desktop companion. */
export default function MainApplicationRoot() {
  return (
    <WorkspaceProvider>
      <MiniAppPresence />
      <MiniAppAgentSurface />
      <App />
    </WorkspaceProvider>
  );
}

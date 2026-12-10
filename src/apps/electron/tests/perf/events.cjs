// Observation only: isolate the push counter from the production bridge and count
// delivery on the main frame, not the number of JS subscribers to each event.
if (process.isMainFrame && location.origin === 'flint://app') {
  const { contextBridge, ipcRenderer } = require('electron');
  let events = null;
  ipcRenderer.on('flint:transport:event', (_e, envelope) => {
    if (events) events.push({ atMs: performance.now(), name: 'event:' + (envelope?.event ?? '(unnamed)') });
  });
  contextBridge.exposeInMainWorld('__flintPerfPush', {
    begin() { events = []; },
    end() { const result = events; events = null; return result; },
  });
}

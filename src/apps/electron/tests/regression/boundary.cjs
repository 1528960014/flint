// Session preload: runs before the production window preload on every navigation.
// Only observes DOM; it does not replace the shell bridge or expose IPC to the page.
if (process.isMainFrame && location.protocol === 'flint:' && location.host === 'app') {
  const { ipcRenderer } = require('electron');
  const selector = '[data-testid="app-error-boundary"]';
  const seen = new WeakSet();
  const check = node => {
    if (node.nodeType !== 1) return;
    const boundary = node.matches(selector) ? node : node.querySelector(selector);
    if (boundary && !seen.has(boundary)) {
      seen.add(boundary);
      ipcRenderer.send('gate:boundary', boundary.textContent.slice(0, 350));
    }
  };
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') check(record.target);
      else record.addedNodes.forEach(check);
    }
  }).observe(document, { subtree: true, childList: true, attributeFilter: ['data-testid'] });
  ipcRenderer.send('gate:watching');
}

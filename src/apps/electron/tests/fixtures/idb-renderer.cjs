// Execute fixture steps in real sandboxed Electron renderers. Source and target
// are different persistent sessions; only their throwaway test root survives restart.
const fs = require('node:fs');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

const root = fs.realpathSync(process.env.FLINT_TEST_IDB_ROOT);
const profile = path.join(root, 'profile');
fs.mkdirSync(profile, { recursive: true });
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  const windows = new Map();
  const results = [];
  try {
    for (const { side, script } of JSON.parse(fs.readFileSync(path.join(root, 'steps.json'), 'utf8'))) {
      let win = windows.get(side);
      if (!win) {
        win = new BrowserWindow({ show: false, webPreferences: {
          sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'persist:' + side,
        } });
        windows.set(side, win);
        await win.loadFile(path.join(root, 'blank.html'));
      }
      try {
        results.push({ ok: true, value: await win.webContents.executeJavaScript(script) });
      } catch (err) {
        results.push({ ok: false, error: String(err) });
      }
    }
    fs.writeFileSync(path.join(root, 'results.json'), JSON.stringify(results));
  } finally {
    for (const win of windows.values()) win.destroy();
  }
  app.quit();
}).catch(err => {
  fs.writeFileSync(path.join(root, 'error.txt'), String(err.stack || err));
  app.exit(1);
});

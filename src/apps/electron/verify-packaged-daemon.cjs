const path = require('node:path');

// electron-builder has copied extraResources by afterPack. Probe that copy too.
module.exports = async ({ appOutDir, electronPlatformName, packager }) => {
  const resources = electronPlatformName === 'darwin'
    ? path.join(appOutDir, packager.appInfo.productFilename + '.app', 'Contents', 'Resources')
    : path.join(appOutDir, 'resources');
  const bin = path.join(resources, 'bin', electronPlatformName === 'win32' ? 'flint-daemon.exe' : 'flint-daemon');
  const { verifyDaemon } = await import('./verify-daemon.mjs');
  verifyDaemon(bin);
};

import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer as httpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { createServer, preview } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { chromium } from 'playwright';
import { desktop as viewport } from '../scenes.mjs';
import { installSampler } from '../sampler.mjs';
import { installMockHost } from '../mock-host.mjs';
import { installLaneE } from './host.mjs';

export const owner = fileURLToPath(new URL('../../../', import.meta.url));
export const root = process.env.FLINT_LANE_E_ROOT ?? owner;
// A production preview is a separate diagnostic, never a replacement for
// the development gate or its before/after directory.
export const builtDir = process.env.FLINT_LANE_E_PREVIEW_DIR;
export const out = process.env.FLINT_POLISH_OUTPUT_DIR ?? path.join(owner,'docs/polish/lane-E',builtDir ? 'preview' : 'after');
export async function withShell(run) {
  const temp = await mkdtemp(path.join(os.tmpdir(),'flint-space-visual-'));
  let vite, http, browser;
  try {
    if (builtDir) {
      vite = await preview({root, configFile:false, envDir:false, build:{outDir:path.resolve(builtDir)},
        preview:{host:'127.0.0.1',port:0,open:false}});
      http = vite.httpServer;
    } else {
      const deps = await realpath(path.join(owner,'../../node_modules'));
      vite = await createServer({ root, configFile:false, envDir:false, cacheDir:path.join(temp,'vite'),
        plugins:[react(),tailwind()], resolve:{alias:{'@':path.join(root,'src')},dedupe:['react','react-dom']},
        optimizeDeps:{entries:['index.html']}, server:{middlewareMode:true,hmr:false,ws:false,watch:null,
          fs:{allow:[root,deps,temp]}} });
      http = httpServer(vite.middlewares);
      await new Promise((resolve,reject) => http.once('error',reject).listen(0,'127.0.0.1',resolve));
    }
    const origin = 'http://127.0.0.1:' + http.address().port;
    browser = await chromium.launch({headless:true});
    async function fixture(mode, measured, diagnostics, skinId) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor:1, locale:'zh-CN',timezoneId:'UTC',
        colorScheme:mode, reducedMotion:'no-preference',serviceWorkers:'block',acceptDownloads:false,
        ...(measured && {recordVideo:{dir:temp,size:viewport}}) });
      await ctx.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() :
        (diagnostics?.blockedRequests.push(new URL(route.request().url()).origin), route.abort()));
      await ctx.routeWebSocket('**/*', socket => diagnostics?.blockedSockets.push(new URL(socket.url()).origin));
      await ctx.addInitScript({content:'(' + installMockHost + ')("empty");(' + installLaneE + ')(' + JSON.stringify({mode,skinId}) + ');'});
      await ctx.addInitScript(installSampler);
      return ctx;
    }
    return await run({origin,fixture,browser});
  } finally {
    await browser?.close();
    if (!builtDir && http?.listening) await new Promise(resolve => http.close(resolve));
    await vite?.close();
    await rm(temp,{recursive:true,force:true,maxRetries:4,retryDelay:200});
  }
}

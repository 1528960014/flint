import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import {
  findHeavyStaticEntryDependencies,
  findStaticCycles,
  formatStaticCycles,
  type ChunkGraphNode,
} from './build/chunk-graph';
import { createChunkAssigner, dependencyPath, lazyChunkFor } from './build/chunk-rules';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const chunkAssigner = createChunkAssigner();

const chunkGuards: Plugin = {
  name: 'flint-chunk-guards',
  apply: 'build',
  buildStart() {
    // Watch rebuilds reuse this config object; the memo must not outlive the module graph.
    chunkAssigner.reset();
  },
  generateBundle: {
    order: 'post',
    handler(_options, bundle) {
      const nodes: ChunkGraphNode[] = Object.values(bundle)
        .filter(chunk => chunk.type === 'chunk')
        .map(chunk => ({
          name: chunk.name,
          fileName: chunk.fileName,
          isEntry: chunk.isEntry,
          imports: chunk.imports,
          dynamicImports: chunk.dynamicImports,
          modules: Object.fromEntries(
            Object.entries(chunk.modules).map(([id, info]) => [id, info.renderedLength] as const),
          ),
        }));
      // FLINT_CHUNK_AUDIT=<file> keeps the evidence for the hotfix report without shipping it.
      const audit = process.env.FLINT_CHUNK_AUDIT;
      if (audit) {
        fs.mkdirSync(path.dirname(audit), { recursive: true });
        fs.writeFileSync(audit, JSON.stringify({ chunks: nodes }, null, 2));
      }
      const cycles = findStaticCycles(nodes);
      if (cycles.length > 0) {
        this.error(`Static chunk cycle: ${formatStaticCycles(cycles)}`);
      }
      // Window routing is dynamic: keep the same heavy-engine ban at each actual boot root.
      const boot = nodes.map(n => ({...n, isEntry:n.isEntry || Object.keys(n.modules).some(id =>
        /\/src\/(?:app\/mount(?:Card|Main)|scenes\/home\/HomeScene)\.tsx$/.test(id.replaceAll('\\','/')))}));
      const heavy = findHeavyStaticEntryDependencies(boot, id => lazyChunkFor(dependencyPath(id)));
      if (heavy.length > 0) {
        this.error(
          `Heavy static entry dependency: ${heavy
            .map(item => `${item.path.join(' -> ')} (${item.module})`)
            .join('; ')}`,
        );
      }
    },
  },
};

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), chunkGuards],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '127.0.0.1',
    port: 1423,
    strictPort: true,
  },
  preview: {
    host: '127.0.0.1',
    port: 1423,
    strictPort: true,
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'chrome132',
    sourcemap: false,
    rollupOptions: {
      output: {
        // Don't assign a lazy module's shared transitive dependencies to its chunk.
        onlyExplicitManualChunks: true,
        // Every chunked module's static dependencies must be chunked too, otherwise Rollup
        // hoists the shared helper into the common ancestor (the entry) and the vendor chunk
        // ends up importing the entry: entry -> vendor -> entry.
        manualChunks: chunkAssigner,
      },
    },
  },
});

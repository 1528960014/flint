import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const HEAVY_CHUNK_MATCHERS: ReadonlyArray<{ chunk: string; test: RegExp }> = [
  { chunk: 'lazy-monaco', test: /[\\/]node_modules[\\/](?:monaco-editor|@monaco-editor)[\\/]/ },
  { chunk: 'lazy-xterm', test: /[\\/]node_modules[\\/]@xterm[\\/]/ },
  { chunk: 'lazy-mermaid', test: /[\\/]node_modules[\\/]mermaid[\\/]/ },
  { chunk: 'lazy-echarts', test: /[\\/]node_modules[\\/]echarts[\\/]/ },
  { chunk: 'lazy-pdf', test: /[\\/]node_modules[\\/](?:pdfjs-dist|pdf-lib)[\\/]/ },
  { chunk: 'lazy-katex', test: /[\\/]node_modules[\\/]katex[\\/]/ },
  { chunk: 'lazy-shiki', test: /[\\/]node_modules[\\/](?:shiki|@shikijs)[\\/]/ },
];

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss()],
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
        manualChunks(id) {
          if (id.includes('vite/preload-helper') || id.includes('commonjsHelpers')) {
            return 'vendor-runtime';
          }
          const shikiLangMatch =
            id.match(/[\\/]@shikijs[\\/]langs[\\/]dist[\\/]([^\\/]+)\.mjs$/) ??
            id.match(/[\\/]shiki[\\/]dist[\\/]langs[\\/]([^\\/]+)\.mjs$/);
          if (shikiLangMatch?.[1]) {
            return `shiki-lang-${shikiLangMatch[1]}`;
          }
          for (const matcher of HEAVY_CHUNK_MATCHERS) {
            if (matcher.test.test(id)) {
              return matcher.chunk;
            }
          }
          if (/[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/.test(id)) {
            return 'vendor-react';
          }
          if (/[\\/]node_modules[\\/]@base-ui[\\/]/.test(id)) {
            return 'vendor-base-ui';
          }
          if (/[\\/]node_modules[\\/](?:postcss|colorjs\.io)[\\/]/.test(id)) {
            return 'vendor-skin';
          }
          return undefined;
        },
      },
    },
  },
});

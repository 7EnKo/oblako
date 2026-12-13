import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));

export default defineConfig({
  build: {
    rollupOptions: {
      input: { harness: here('./index.html'), bench: here('./bench.html'), wprobe: here('./w.html'), pages: here('./pages.html') }
    }
  }
});

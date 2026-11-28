import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

/* Отметка сборки идёт в заголовок окна: иначе по вкладке не видно, что на сайте
   уже новая версия. Отметку ставит сама сборка, поэтому номер меняется каждый раз. */
const d = new Date();
const pad = (n) => String(n).padStart(2, '0');
const build = [pad(d.getDate()), pad(d.getMonth() + 1)].join('.') +
  ' ' + [pad(d.getHours()), pad(d.getMinutes())].join(':');

export default defineConfig({
  plugins: [svelte()],
  base: './',
  define: { __BUILD__: JSON.stringify(build) },
  build: { outDir: 'dist', assetsDir: 'assets', target: 'es2019', cssCodeSplit: false, modulePreload: false }
});

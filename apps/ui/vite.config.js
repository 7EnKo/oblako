import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

/* Отметка сборки идёт в заголовок окна: иначе по вкладке не видно, что на сайте
   уже новая версия. По умолчанию отметку ставит сама сборка (номер меняется
   каждый раз). Если нужно повторить уже выложенную сборку байт в байт, отметку
   можно задать снаружи: BUILD_STAMP="02.12 08:27" npm run build. */
const d = new Date();
const pad = (n) => String(n).padStart(2, '0');
const ver = process.env.APP_VER || '157';
const build = process.env.BUILD_STAMP ||
  ([pad(d.getDate()), pad(d.getMonth() + 1)].join('.') +
  ' ' + [pad(d.getHours()), pad(d.getMinutes())].join(':'));

export default defineConfig({
  plugins: [svelte()],
  base: './',
  define: { __BUILD__: JSON.stringify(build), __VER__: JSON.stringify(ver) },
  build: { outDir: 'dist', assetsDir: 'assets', target: 'es2019', cssCodeSplit: false, modulePreload: false }
});

import adapter from '@sveltejs/adapter-static';

/* Сайт лежит не в корне домена, а по адресу /cloud/. Основу пути задаём здесь:
   от неё считаются и адреса разделов, и пути к собранным кускам. Для местной
   проверки можно переопределить: BASE_PATH="" npm run dev */
const base = process.env.BASE_PATH === undefined ? '/cloud' : process.env.BASE_PATH;

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    adapter: adapter({
      pages: 'build',
      assets: 'build',
      fallback: 'index.html',
      precompress: false,
      strict: false
    }),
    paths: { base, relative: false },
    /* Служебный идентификатор сборки. По умолчанию — метка времени, поэтому
       каждая сборка уникальна. Задав его снаружи (BUILD_VER=... npm run build),
       сборку можно повторить «байт в байт» — удобно для сверки выложенной
       сборки с исходниками. */
    version: { name: process.env.BUILD_VER || Date.now().toString() },
    prerender: { entries: [] }
  }
};

export default config;

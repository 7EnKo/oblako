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
    /* Служебный идентификатор сборки — один на всю сборку. Задав его снаружи
       (BUILD_VER=... npm run build), сборку можно повторить «байт в байт».
       По умолчанию это метка времени, поэтому каждая сборка уникальна.
       Значение считается один раз на весь запуск: сборщик читает этот файл
       повторно (отдельно для серверной и клиентской части), и при каждом
       чтении Date.now() давал бы новое число — тогда часть кусков получала бы
       один опознавательный код, а часть другой, и готовая страница не
       запускалась вовсе (чёрный экран). */
    version: {
      name: globalThis.__OBLAKO_BUILD_VER__ ||
        (globalThis.__OBLAKO_BUILD_VER__ = process.env.BUILD_VER || Date.now().toString())
    },
    prerender: { entries: [] }
  }
};

export default config;

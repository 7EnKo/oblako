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
    prerender: { entries: [] }
  }
};

export default config;

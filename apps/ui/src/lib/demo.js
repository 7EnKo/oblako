/* ============================================================
   Примерные данные для предпросмотра вида.
   Это НЕ файлы пользователя: имена и размеры выдуманы специально,
   чтобы можно было показать внешний вид интерфейса без входа.
   ============================================================ */

const now = Math.floor(Date.now() / 1000);
let seq = 1000000000;

function f(dir, name, size, ctime, kind) {
  return {
    fs_id: ++seq,
    server_filename: name,
    path: (dir === '/' ? '' : dir) + '/' + name,
    size: size,
    server_ctime: ctime,
    category: kind || 0,
    isdir: 0
  };
}

function d(dir, name, ctime) {
  return {
    fs_id: ++seq,
    server_filename: name,
    path: (dir === '/' ? '' : dir) + '/' + name,
    size: 0,
    server_ctime: ctime,
    category: 0,
    isdir: 1
  };
}

const D = 86400;

const video = [
  f('/Видео', 'Отпуск-2025-море.mp4', 812_453_889, now - 3 * D),
  f('/Видео', 'Кино-вечер-дубль-2.mkv', 2_184_112_004, now - 9 * D),
  f('/Видео', 'Лекция-по-физике.mp4', 634_209_112, now - 21 * D),
  f('/Видео', 'Ролик-для-созвона.mp4', 71_882_120, now - 40 * D)
];

const photo = [
  f('/Фото', 'IMG_2041.jpg', 4_218_664, now - 1 * D),
  f('/Фото', 'IMG_2042.jpg', 4_772_015, now - 1 * D),
  f('/Фото', 'Панорама-горы.jpg', 11_402_882, now - 6 * D),
  f('/Фото', 'Скриншот-отчёта.png', 1_204_882, now - 12 * D),
  f('/Фото', 'Семейный-портрет.jpg', 8_120_664, now - 55 * D)
];

const docs = [
  f('/Документы', 'Договор-аренды.pdf', 1_882_004, now - 4 * D),
  f('/Документы', 'Смета-на-ремонт.xlsx', 342_118, now - 8 * D),
  f('/Документы', 'Конспект-лекций.docx', 88_204, now - 15 * D),
  f('/Документы', 'Презентация-проекта.pptx', 6_502_118, now - 30 * D)
];

const music = [
  f('/Музыка', 'Плейлист-для-поездки.mp3', 9_882_004, now - 2 * D),
  f('/Музыка', 'Запись-репетиции.m4a', 41_220_118, now - 19 * D)
];

const archives = [
  f('/Архивы', 'Резервная-копия-телефона.zip', 5_412_882_004, now - 27 * D),
  f('/Архивы', 'Старые-проекты.rar', 1_204_882_004, now - 70 * D),
  f('/Архивы', 'Фото-архив-2019-2023.zip', 3_118_204_882, now - 120 * D)
];

const root = [
  d('/', 'Видео', now - 300 * D),
  d('/', 'Фото', now - 300 * D),
  d('/', 'Документы', now - 280 * D),
  d('/', 'Музыка', now - 260 * D),
  d('/', 'Архивы', now - 400 * D),
  f('/', 'Прочитать-позже.txt', 2_118, now - 5 * D)
];

export const DEMO_FILES = {
  '/': root,
  '/Видео': video,
  '/Фото': photo,
  '/Документы': docs,
  '/Музыка': music,
  '/Архивы': archives,
  '/избранное': [video[0], docs[0], photo[2]]
};

/* Пример корзины: у каждого объекта видно, сколько дней он ещё там пролежит. */
export const DEMO_TRASH = [
  Object.assign({}, docs[1], { leftTime: 9 }),
  Object.assign({}, music[1], { leftTime: 10 }),
  Object.assign({}, archives[1], { leftTime: 4 }),
  Object.assign({}, root[2], { leftTime: 10 })
];

export const DEMO_QUOTA = {
  used: 72_452_118_004,
  total: 222_651_880_960,
  free: 150_199_762_956
};

export const DEMO_USER = { name: 'Иван (предпросмотр)', photo: '', vip: false };

export function DEMO_SEARCH(key) {
  const q = String(key || '').toLowerCase();
  if (!q) return [];
  const all = [].concat(root, video, photo, docs, music, archives).filter((x) => !x.isdir);
  // в примере ищем и по имени, и по папке — так же удобно, как в жизни
  return all.filter((x) => (x.server_filename + ' ' + x.path).toLowerCase().indexOf(q) !== -1);
}

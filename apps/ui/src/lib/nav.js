/* Переходы по разделам и окно показа файла.
   Раньше адрес собирался вручную в виде «#/files/<путь>», а разбор адреса жил
   в App.svelte. Теперь адресами занимается SvelteKit: здесь только сборка
   путей и общая для разделов пометка открытого файла. */

import { writable } from 'svelte/store';
import { goto } from '$app/navigation';
import { base } from '$app/paths';
import { join } from './format.js';

/* Открытый для просмотра свой файл: { item, dir, hidden } или null.
   Окно показа живёт в оболочке, поэтому пометку держим отдельно — её ставят
   разделы, а читает оболочка. */
export const viewer = writable(null);

/* Путь к папке в адресе: каждый кусок кодируется отдельно, чтобы косая черта
   оставалась разделителем сегментов, а не попадала в адрес как «%2F». */
export function dirUrl(dir) {
  const parts = String(dir || '/').split('/').filter(Boolean).map(encodeURIComponent);
  return base + '/files' + (parts.length ? '/' + parts.join('/') : '');
}

export function openDir(dir) {
  goto(dirUrl(dir));
}

/* Папку открываем переходом, файл — окном показа поверх раздела. */
export function openItem(item, dir) {
  if (!item) return;
  if (item.isdir) openDir(join(dir, item.server_filename));
  else viewer.set({ item, dir, hidden: false });
}

export function hideViewer() {
  viewer.update((v) => (v ? Object.assign({}, v, { hidden: true }) : v));
}

export function showViewer() {
  viewer.update((v) => (v ? Object.assign({}, v, { hidden: false }) : v));
}

/* История просмотра без открытого файла: панель показывает недавние файлы.
   Пометку «история» держим рядом с файлом — тогда сворачивание и возврат
   панели работают для обоих случаев одинаково. */
export function openHistory(dir) {
  viewer.set({ item: null, dir: dir || '/', hidden: false, history: true });
}

export function closeViewer() {
  viewer.set(null);
}

/* Поиск: запрос уходит отдельным сегментом адреса. */
export function openSearch(q) {
  const s = String(q || '').trim();
  if (s) goto(base + '/search/' + encodeURIComponent(s));
}

/* Режим предпросмотра включается пометкой ?demo=1 в адресе и переживает
   переходы по разделам. */
export function demoFrom(url) {
  try { return url.searchParams.get('demo') === '1'; } catch (e) { return false; }
}

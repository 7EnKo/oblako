/* ============================================================
   Подписи к строкам списка файлов — в отдельном потоке.

   У папки бывает несколько тысяч объектов, и считать подписи (вид значка,
   размер, дату, остаток срока в корзине) для каждого прямо во время показа
   нельзя: главный поток занят отрисовкой, и список начинает «заикаться» при
   прокрутке. Поэтому счёт уходит сюда, а страница только рисует готовое.
   ============================================================ */

import { humanSize, humanDate, kindOf, plural } from './format.js';

/* Сколько осталось лежать в корзине — то же правило, что и на странице. */
function leftTextOf(it) {
  const d = Number(it.leftTime);
  if (!d || d < 0) return 'срок хранения на исходе';
  return 'осталось ' + d + ' ' + plural(d, 'день', 'дня', 'дней');
}

/* Одна строка списка: всё, что нужно для показа, уже готовыми строками. */
function rowOf(it) {
  const k = kindOf(it) || {};
  const dir = !!it.isdir;
  return {
    cls: k.cls || '',
    ext: k.ext || '',
    label: k.label || '',
    dir: dir,
    sizeText: dir ? '' : humanSize(it.size),
    shortDate: humanDate(it.server_ctime).slice(0, 10),
    fullDate: humanDate(it.server_ctime).slice(0, 16),
    leftText: dir ? '' : leftTextOf(it)
  };
}

self.onmessage = (e) => {
  const d = e.data || {};
  const map = {};
  const rows = d.rows || [];
  for (let i = 0; i < rows.length; i += 1) {
    const it = rows[i];
    if (!it) continue;
    map[String(it.fs_id)] = rowOf(it);
  }
  self.postMessage({ seq: d.seq, map: map });
};

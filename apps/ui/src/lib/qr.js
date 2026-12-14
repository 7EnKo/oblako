/* Картинка QR для публичной ссылки — собирается прямо в браузере: ссылка
   никуда не уходит, наш сервер в этом не участвует.

   Сборщик лежит рядом без изменений: qrcode-generator 2.0.4, автор Kazuhiko
   Arase, лицензия MIT (текст и источник — в начале самого файла
   qrcode-generator.js). Взят целиком, чтобы обновление было предсказуемым, а
   проверка — сравнимой с эталоном. */
import qrcode from './qrcode-generator.js';

/* Белое поле вокруг кода, в клетках. Без него сканеры спотыкаются, поэтому
   поле никогда не убираем. */
const QUIET = 4;
const LEVEL = 'M';

/* Готовая разметка картинки: видна на экране, её же можно сохранить файлом.
   Тёмные клетки рисуем простыми квадратами — это и есть устройство кода,
   поэтому картинка остаётся чёткой и в мелком виде, и в крупном. */
export function qrSvg(text) {
  const qr = qrcode(0, LEVEL);      // 0 — размер кода подбирается сам
  qr.addData(String(text || ''));
  qr.make();
  const n = qr.getModuleCount();
  const box = n + QUIET * 2;
  let d = '';
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      if (!qr.isDark(row, col)) continue;
      const x = col + QUIET, y = row + QUIET;
      d += 'M' + x + ',' + y + 'H' + (x + 1) + 'V' + (y + 1) + 'H' + x + 'z';
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + box + '" height="' + box +
    '" viewBox="0 0 ' + box + ' ' + box + '" shape-rendering="crispEdges"><path d="' + d + '"/></svg>';
}

/* Сохранить картинку файлом: страница готовит её тут же, без похода наружу. */
export function qrSave(text, name) {
  const blob = new Blob([qrSvg(text)], { type: 'image/svg+xml' });
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = String(name || 'qr') + '.svg';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 5000);
}

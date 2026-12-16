/* ============================================================
   Скачивание файла в загрузки.
   Одно нажатие — один готовый файл, без новой вкладки: крупный файл
   отдаём браузеру скрытой рамкой (окно не мешает и не мелькает), а
   небольшой забираем целиком — так сразу видно, если файл не отдался.
   Имя всегда с расширением: без него скачанное часто не открывается.
   Правила одни и те же для беседы и для облака.
   ============================================================ */

import { downloadLink, fileDownload, blobUrl, knownLink } from './api.js';
import { toTypeOf } from './aiAttach.js';

/* Крупнее этого размера отдаём браузеру потóком: держать такой файл целиком
   в памяти страницы незачем. */
const VIA_FRAME = 8 * 1024 * 1024;

/* Подсказки наружу: сказать, что происходит, и придержать повторное нажатие.
   Что именно за подсказки — решает тот, кто зовёт: у беседы это строка внизу,
   у облака — строка под заголовком. */
function tell(h, msg, busy) {
  if (h && h.say) h.say(msg, busy);
}

/* Расширение — только в самом конце имени («.txt», «.png»); точка внутри
   имени расширением не считается. */
export function extTail(s) {
  const m = /\.([A-Za-z0-9]{1,6})$/.exec(String(s || ''));
  return m ? m[1].toLowerCase() : '';
}

/* Служба дописывает к имени файла дату вида «_20261124_015216». Для скачанного
   файла её убираем, а своё расширение оставляем. */
export function dropSrvDate(s) {
  const m = /^(.*?)_(19|20)\d{2}[01]\d[0-3]\d_[0-2]\d[0-5]\d[0-5]\d(\.[A-Za-z0-9]{1,6})?$/.exec(String(s || ''));
  return m && m[1] ? m[1] + (m[3] || '') : s;
}

/* Имя, под которым файл уйдёт в загрузки: всегда с расширением. */
export function saveName(f) {
  const src = f || {};
  const showed = String(src.server_filename || src.filename || src.title || src.name || 'file');
  let n = showed.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'file';
  if (!extTail(n)) {
    const ext = extOf(src);
    if (ext && ext !== 'file') n += '.' + ext;
  }
  return n;
}

/* Вид файла по имени: у вложений ответа имя бывает без расширения, а вид
   приходит отдельным полем. */
function extOf(f) {
  const x = f || {};
  const name = String(x.server_filename || x.filename || x.title || x.name || '');
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/* Забираем файл у нашей страницы скачивания и отдаём браузеру готовым файлом:
   без новой вкладки и всегда с расширением. Одно нажатие — один файл. */
export async function saveHidden(url, name, hook) {
  const h = hook || {};
  if (h.busy && h.busy()) return true;      /* уже идёт скачивание — второй раз не начинаем */
  if (h.hold) h.hold(true);
  tell(h, 'Готовлю файл: ' + name, true);
  try {
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) return false;
    const blob = await res.blob();
    if (!blob || !blob.size) return false;
    if (String(blob.type || '').indexOf('json') >= 0) return false;
    /* Имя берём у службы, если у нашего нет расширения: служба иногда отдаёт
       файл с урезанным именем, и без расширения он не открывается. */
    let out = name;
    try {
      const cd = res.headers.get('content-disposition') || '';
      const mn = /filename\*=UTF-8''([^;]+)/i.exec(cd) || /filename="([^"]+)"/i.exec(cd);
      if (mn) {
        const srv = decodeURIComponent(mn[1]);
        if (srv && extTail(srv) && !extTail(out)) out = srv;
      }
    } catch (e) { /* оставим своё имя */ }
    out = dropSrvDate(out);
    /* Имя не должно нести путь: у записи архива оно приходит видом
       «Папка/файл.txt», и браузер подставлял бы папку в само название. */
    out = String(out).replace(/[\\/]+/g, '_') || 'file';
    const obj = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = obj; a.download = out; a.rel = 'noopener'; a.style.display = 'none';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(obj); } catch (e) {} }, 60000);
    tell(h, 'Скачивание началось: ' + out);
    return true;
  } catch (e) {
    return false;
  } finally { if (h.hold) h.hold(false); }
}

/* Большой файл отдаём браузеру потóком через скрытую рамку: окно не мелькает,
   качается сразу, а имя с расширением берётся из ответа службы. Маленький
   забираем целиком — так сразу видно, если файл не отдался. */
export function startDownload(url, name, size, hook) {
  const h = hook || {};
  const n = Number(size || 0);
  if (n > VIA_FRAME || !(n > 0)) {
    tell(h, 'Начинаю скачивание: ' + name, true);
    const fr = document.createElement('iframe');
    fr.style.display = 'none';
    fr.setAttribute('aria-hidden', 'true');
    fr.src = url;
    fr.onload = () => {
      try {
        const t = (fr.contentDocument && fr.contentDocument.body) ? fr.contentDocument.body.innerText : '';
        if (t && t.indexOf('error') >= 0) tell(h, 'Не получилось: служба не отдала этот файл.');
      } catch (e) { /* рамка закрыта для чтения — значит, идёт скачивание */ }
    };
    document.body.appendChild(fr);
    if (h.hold) h.hold(true);
    setTimeout(() => { if (h.hold) h.hold(false); if (h.spin) h.spin(false); }, 2500);
    return;
  }
  saveHidden(url, name, h).then((ok) => {
    if (!ok) tell(h, 'Сохранить не получилось — файл не отдался. Попробуйте ещё раз.');
  });
}

/* Файл уже открыт в окне показа. Байты у окна уже есть, поэтому качаем по тому
   же адресу, по которому шёл показ: в службу не ходим и заново файл не тянем —
   берём готовое из памяти окна. Так же ведёт себя и беседа: адрес у неё уже
   под рукой, и показ со скачиванием идут одним путём. Крупный файл отдаём
   обычным путём: держать его целиком в памяти страницы незачем. */
export function downloadShown(url, f, hook) {
  const h = hook || {};
  const n = Number((f && f.size) || 0);
  if (!url || !(n > 0) || n > VIA_FRAME) return false;
  const name = saveName(f);
  tell(h, 'Готовим файл…', true);
  saveHidden(url, name, h).then((ok) => {
    if (!ok) tell(h, 'Сохранить не получилось — файл не отдался. Попробуйте ещё раз.');
  });
  return true;
}

/* Файл из облака: ссылку берём у службы, а отдаём её нашей странице скачивания.
   Тем же путём идёт и скачивание из беседы — поэтому поведение совпадает. */
export async function downloadOwn(f, hook) {
  const h = hook || {};
  const item = f || {};
  const name = saveName(item);
  const id = String(item.fs_id || item.doc_id || '');
  let direct = item.raw || item.url || item.dlink || item.raw_url || item.download_url || item.link || item.src || '';
  /* У вложения ответа адрес уже при нём; у своего файла спрашиваем ссылку по
     его номеру, а если служба не дала — тем же путём, каким её берёт беседа. */
  if (!direct && id) {
    /* Если адрес уже выправлен (файл открывали в окне показа), заминки на
       этот шаг не будет — и пометка о нём только сбивала бы с толку. */
    if (!knownLink(id)) tell(h, 'Готовим ссылку…', true);
    try { direct = await downloadLink(id); } catch (e) { direct = ''; }
    if (!direct || direct === '#') {
      try {
        direct = await fileDownload({ docId: id, toType: toTypeOf(item), filename: item.server_filename || name });
      } catch (e) { direct = ''; }
    }
  }
  if (!direct || direct === '#') { tell(h, 'Ссылку на файл получить не удалось.'); return; }
  tell(h, 'Готовим файл…', true);
  startDownload(blobUrl(direct, item.server_filename || name, '', true), name, item.size, h);
}

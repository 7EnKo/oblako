/* ============================================================
   История просмотра: последние открытые файлы с миниатюрами.

   Помним до 20 записей: имя, вид, время, миниатюру и самое нужное
   о файле, чтобы открыть его снова. Для картинок миниатюра — сама
   картинка, уменьшенная до небольшого снимка; для документов и
   текстов — начало первой страницы (несколько строк). Всё это
   небольшое (десятки килобайт на запись), поэтому живёт в обычной
   памяти браузера и переживает перезагрузку страницы.
   ============================================================ */

import { pvDrop, pvWipe } from './pvstore.js';
import { pvKeyIn } from './pvscope.js';

export const HIST_KEY = 'tb.pv.history';
/* Свой список у каждой панели: у облака — эта кладка, у беседы — со
   словом «chat» впереди. */
function histKeyName() { return pvKeyIn(HIST_KEY); }
export const HIST_MAX = 20;
/* Сколько записей упаковки берём в саму запись истории (для показа). */
export const HIST_LIST = 12;

/* Сколько строк и знаков берём в миниатюру текста. */
const SNIP_LINES = 9;
const SNIP_W = 44;

/* Читаем историю. Всё, что не похоже на запись, молча отбрасываем. */
export function histLoad() {
  try {
    const a = JSON.parse(localStorage.getItem(histKeyName()) || '[]');
    if (!Array.isArray(a)) return [];
    return a.filter((x) => x && x.key && x.name).slice(0, HIST_MAX);
  } catch (e) { return []; }
}

/* Пишем историю. Если место кончилось — убираем снимки у самых старых
   записей по одной, пока не поместится: свежие карточки остаются с картинками,
   а сами записи важнее снимков. */
export function histSave(list) {
  const cut = (list || []).slice(0, HIST_MAX);
  const key = histKeyName();
  const bare = (i) => Object.assign({}, cut[i], { thumb: '', src: '' });
  const put = (n) => {
    const a = cut.slice();
    for (let i = n; i < a.length; i++) a[i] = bare(i);
    localStorage.setItem(key, JSON.stringify(a));
  };
  try { put(cut.length); return; } catch (e) { /* не влезло — ниже попробуем полегче */ }
  for (let keep = cut.length - 1; keep >= 0; keep--) {
    try { put(keep); return; } catch (e2) { /* всё ещё не влезает */ }
  }
}

/* Чем файл опознаётся в истории: его номер в облаке, а если номера нет —
   путь или имя. */
export function histKey(item, name) {
  const x = item || {};
  return String(x.fs_id || x.path || name || '');
}

/* Что запомнить о файле, чтобы открыть его снова после перезагрузки. */
export function histItemOf(item, name) {
  const x = item || {};
  return {
    fs_id: x.fs_id,
    server_filename: x.server_filename || name || '',
    title: x.title || x.server_filename || name || '',
    size: x.size || 0,
    path: x.path || '',
    category: x.category,
    md5: x.md5,
    content_type: x.content_type,
    file_type: x.file_type,
    /* Файлы из беседы опознаются иначе: у них есть свой номер и адреса,
       а номера в облаке может и не быть. */
    filename: x.filename || x.server_filename || name || '',
    doc_id: x.doc_id,
    url: x.url || '',
    preview: x.preview || ''
  };
}

/* Добавляем запись наверх; такой же файл, если уже был, поднимаем
   наверх, а не плодим второй раз. Возвращаем получившийся список. */
export function histAdd(rec) {
  if (!rec || !rec.key) return histLoad();
  const list = histLoad().filter((x) => x.key !== rec.key);
  list.unshift(rec);
  const cut = list.slice(0, HIST_MAX);
  histSave(cut);
  return cut;
}

/* Запись уже в истории, но настоящий снимок получился позже (картинка
   пришла через службу): заменяем её картинку, порядок не меняем. */
export function histThumb(key, thumb) {
  if (!key || !thumb) return histLoad();
  const list = histLoad();
  let hit = false;
  for (const x of list) {
    if (x.key === key) { x.thumb = thumb; x.src = ''; hit = true; break; }
  }
  if (hit) histSave(list);
  return list;
}

export function histDrop(key) {
  const list = histLoad().filter((x) => x.key !== key);
  histSave(list);
  /* Запись убрали — и припомненное содержимое этого файла больше не нужно. */
  pvDrop(key);
  return list;
}

export function histClear() {
  try { localStorage.removeItem(histKeyName()); } catch (e) { /* нечего убирать */ }
  pvWipe();
}

/* Строки перечня упаковки для записи в истории и для быстрого показа:
   имя и размер каждой записи, папки с пометкой. */
export function histListLines(entries, sizeText, limit) {
  const n = Number(limit) || HIST_LIST;
  const a = (entries || []).slice(0, n).map((e) =>
    (e.dir ? '📁 ' : '') + String(e.name || '') +
    (e.size && sizeText ? '  ' + sizeText(e.size) : ''));
  return a.length ? a : null;
}

/* Слово для записи без картинки и без строк: чтобы в истории было видно,
   что это за файл, даже если в имени нет привычного окончания. */
export function histWord(mode) {
  const w = {
    pic: 'картинка', video: 'видео', audio: 'звук',
    archive: 'архив', docx: 'документ', pdf: 'документ',
    page: 'страница', md: 'документ', text: 'текст', code: 'код'
  }[String(mode || '')];
  return w || 'файл';
}

/* Миниатюра картинки: уменьшенный снимок самого изображения. Если
   снимок сделать нельзя (картинка ещё не готова или закрыта чужим
   правилом), возвращаем пустую строку — покажем значок вида.

   Снимок держим крупным (до 760 точек по длинной стороне) и в сжатом
   виде: на экране карточка шириной около 540 точек, и прежние 320 точек
   при таком увеличении выглядели мутно. Меньше исходной картинку не
   растягиваем. WebP, если браузер его умеет, — он легче при том же
   качестве; иначе обычный JPEG. */
export function histImageThumb(img, max) {
  try {
    /* Годится и картинка, и готовый холст (страница документа). */
    const w = img.naturalWidth || img.width, h = img.naturalHeight || img.height;
    if (!w || !h) return '';
    const lim = max || 760;
    const k = Math.min(1, lim / Math.max(w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * k));
    c.height = Math.max(1, Math.round(h * k));
    const g = c.getContext('2d');
    if (!g) return '';
    /* Уменьшаем аккуратно: без резких ступенек на краях. */
    try { g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'; } catch (e) { /* необязательно */ }
    g.drawImage(img, 0, 0, c.width, c.height);
    const webp = c.toDataURL('image/webp', 0.86);
    if (webp.indexOf('data:image/webp') === 0) return webp;
    return c.toDataURL('image/jpeg', 0.86);
  } catch (e) { return ''; }
}

/* Начало текста для миниатюры «первой страницы»: несколько первых
   непустых строк, каждая обрезана по ширине. */
export function histSnip(text) {
  const all = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < all.length && out.length < SNIP_LINES; i++) {
    const ln = all[i].replace(/\s+$/, '').replace(/\t/g, '  ');
    if (!ln.trim()) continue;
    out.push(ln.length > SNIP_W ? ln.slice(0, SNIP_W) + '…' : ln);
  }
  return out.length ? out : null;
}

/* Текст из разметки документа — чтобы у документа Word тоже была
   миниатюра «первой страницы». Теги снимаем без выполнения чего-либо. */
export function histTextFromHtml(html) {
  return String(html == null ? '' : html)
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

/* Когда это было — коротко и по-человечески. */
export function histWhen(at) {
  const t = Number(at) || 0;
  if (!t) return '';
  const d = new Date(t), now = new Date();
  const diff = (now.getTime() - t) / 1000;
  if (diff >= 0 && diff < 60) return 'только что';
  if (diff >= 0 && diff < 3600) return Math.round(diff / 60) + ' мин назад';
  const hm = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  const day0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (t >= day0) return 'сегодня ' + hm;
  if (t >= day0 - 86400000) return 'вчера ' + hm;
  return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0') + ' ' + hm;
}

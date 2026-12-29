/* ============================================================
   Что это за файл и как его показывать — один общий разбор для
   предпросмотра в облаке и в беседе с помощником.

   Раньше правила были записаны дважды (в каждом предпросмотре свои
   списки видов и своё решение о показе), поэтому они расходились: в беседе
   архивы показывались, а в облаке — нет. Теперь и списки видов, и решение
   о показе, и разбор архива живут здесь, а оба предпросмотра берут их
   отсюда — одни и те же правила и один и тот же код.
   ============================================================ */
import JSZip from 'jszip';
import { extOfName, docKind, isCodeName, renderMarkdown, renderCodeFile,
  renderPlain } from './docview.js';

export const IMAGES = ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'avif', 'heic'];
export const VIDEOS = ['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv', 'avi'];
export const SOUNDS = ['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus'];
export const PAGES = ['html', 'htm', 'xhtml', 'mhtml', 'mht'];
export const PACKS = ['zip', 'cbz', 'jar', 'apk', 'epub', 'xpi', 'vsix', 'whl',
  'tar', 'gz', 'tgz', 'tar.gz', 'xz', 'bz2', '7z', 'rar'];
export const TEXTS = ['md', 'markdown', 'mdown', 'mkd', 'mdx', 'txt', 'text', 'csv', 'tsv',
  'json', 'jsonl', 'log', 'ini', 'cfg', 'conf', 'toml', 'env', 'sql', 'srt', 'vtt', 'diff',
  'patch', 'm3u', 'pls', 'rst', 'adoc', 'tex', 'bib', 'cmake', 'mk', 'makefile',
  'dockerfile', 'gradle', 'properties', 'reg', 'service', 'unit', 'license', 'readme'];

const has = (list, name) => list.indexOf(extOfName(name)) >= 0;

export function isImageName(name) { return has(IMAGES, name); }
export function isVideoName(name) { return has(VIDEOS, name); }
export function isSoundName(name) { return has(SOUNDS, name); }
export function isHtmlName(name) { return has(PAGES, name); }
export function isPackageName(name) { return has(PACKS, name); }
export function isTextName(name) { return TEXTS.indexOf(extOfName(name)) >= 0 || isCodeName(name); }

/* Что за файл и как его показывать. Один ответ для обоих предпросмотров:
   image, video, sound, pdf, word, md, code, page, archive, text, other. */
export function previewMode(name) {
  const e = extOfName(name);
  if (IMAGES.indexOf(e) >= 0) return 'image';
  if (VIDEOS.indexOf(e) >= 0) return 'video';
  if (SOUNDS.indexOf(e) >= 0) return 'sound';
  if (e === 'pdf') return 'pdf';
  const k = docKind(name);
  if (k === 'docx') return 'word';
  if (k === 'md') return 'md';
  if (PAGES.indexOf(e) >= 0) return 'page';
  if (isCodeName(name)) return 'code';
  if (PACKS.indexOf(e) >= 0) return 'archive';
  if (TEXTS.indexOf(e) >= 0) return 'text';
  return 'other';
}

/* Виды, которые мы показываем точно: картинки, видео, звук, страницы, тексты
   и разметка, а ещё упаковки, которые разбираем сами. Всё, что в этот список
   не попало, не запрещаем смотреть: сперва пробуем показать, а не вышло —
   предлагаем скачать. Так человек не упирается в отказ на незнакомом виде. */
export function opensForSure(name) {
  const m = previewMode(name);
  return m === 'image' || m === 'video' || m === 'sound' || m === 'pdf' ||
    m === 'word' || m === 'md' || m === 'page' || m === 'code' || m === 'text' ||
    m === 'archive';
}

/* Начало файла как у упаковки (PK). */
export function looksLikePackage(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  return u.length > 4 && u[0] === 0x50 && u[1] === 0x4b;
}

/* Какая это упаковка по самим байтам: zip, gzip (а в нём обычно tar),
   обычный tar, rar или 7z. Пустая строка — ни одна из известных. */
export function archiveSignature(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (u.length > 4 && u[0] === 0x50 && u[1] === 0x4b) return 'zip';
  if (u.length > 2 && u[0] === 0x1f && u[1] === 0x8b) return 'gzip';
  if (u.length > 262 && u[257] === 0x75 && u[258] === 0x73 && u[259] === 0x74 && u[260] === 0x61 && u[261] === 0x72) return 'tar';
  if (u.length > 8 && u[0] === 0x52 && u[1] === 0x61 && u[2] === 0x72 && u[3] === 0x21) return 'rar';
  if (u.length > 8 && u[0] === 0x37 && u[1] === 0x7a && u[2] === 0xbc && u[3] === 0xaf) return '7z';
  return '';
}

/* Упаковка ли это: умеем ли её разбирать. tar и gzip разбираем сами,
   rar и 7z — нет, про них честно скажем. */
export function looksArchive(bytes) {
  return archiveSignature(bytes) !== '';
}

/* Что умеет сам браузер: zip и его родня, обычный tar, а также gzip
   (внутри него обычно tar). Остальные упаковки браузер не разберёт. */
export const BROWSER_PACKS = ['zip', 'cbz', 'jar', 'apk', 'epub', 'xpi', 'vsix', 'whl',
  'tar', 'gz', 'tgz'];
/* Упаковок с такими расширениями не разбирает никто: ни браузер, ни служба.
   Про них честно говорим сразу — качать их в браузер бессмысленно. */
export const NO_READER_PACKS = ['xz', 'bz2', 'txz', 'tbz2'];
/* Их перечень бывает виден, а вот запись без всего архива не достать. */
export const WHOLE_ONLY_PACKS = ['7z', 'rar'];

export function browserPack(name) { return BROWSER_PACKS.indexOf(extOfName(name)) >= 0; }
export function noReaderPack(name) { return NO_READER_PACKS.indexOf(extOfName(name)) >= 0; }
export function wholeOnlyPack(name) { return WHOLE_ONLY_PACKS.indexOf(extOfName(name)) >= 0; }

/* Надписи, которые говорят «сейчас работаем». Одно правило на всё приложение:
   и в облаке, и в беседе, и по публичной ссылке такую надпись показываем с
   ходом загрузки — тем же крутящимся кольцом. Раньше панели писали просто
   строку, и казалось, что страница встала. */
const BUSY_NOTES = [
  /^Читаем/, /^Открываем/, /^Смотрим, что/, /^Собираем/, /^Получаем/, /^Скачиваем/, /^Разбиваем/,
  /^Готовим/, /^Разжимаем/, /^Спрашиваем у службы/, /^Показываю первые строки/,
  /^Уменьшенной копии нет/
];
export function busyNote(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  for (let i = 0; i < BUSY_NOTES.length; i++) if (BUSY_NOTES[i].test(s)) return true;
  return false;
}

/* Обычный .gz — это один сжатый файл, а не упаковка: браузер разжимает его
   сам, поэтому содержимое можно показать прямо здесь. */
export function singleGzName(name) {
  const s = String(name || '').toLowerCase();
  return extOfName(s) === 'gz' && !/\.tar\.gz$/.test(s);
}

/* Разжать gzip-поток прямо в браузере — по явной надобности. */
export async function gunzipBytes(bytes) {
  try { return await gunzip(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0)); }
  catch (e) { return null; }
}


export function textFromBytes(bytes) {
  try { return new TextDecoder('utf-8').decode(bytes); } catch (e) { return ''; }
}

/* Двоичный ли файл: если в начале есть нулевые байты — текстом его не
   показать, на экране был бы мусор. */
export function looksBinary(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const n = Math.min(u.length, 4000);
  for (let i = 0; i < n; i++) if (u[i] === 0) return true;
  return false;
}

/* Разбор архива: что внутри и сколько это в распакованном виде. Текстовые
   записи читаем сразу — их и показываем при выборе. Понимаем три вида
   упаковок: обычную (zip), сжатую целиком (gz и tgz) и простой tar. */
export async function readArchive(bytes, opts) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  const sig = archiveSignature(u);
  if (sig === 'gzip') {
    try { return await readTar(await gunzip(u), opts); } catch (e) { return null; }
  }
  if (sig === 'tar') return readTar(u, opts);
  if (sig !== 'zip') return null;
  return readZip(u, opts);
}

/* Распаковать сжатое целиком: браузер умеет это сам. */
async function gunzip(u) {
  if (typeof DecompressionStream !== 'function') return null;
  const st = new Blob([u]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(st).arrayBuffer());
}

/* Поле заголовка tar — байты до нуля. Имя записи в tar принято хранить
   в UTF-8; раньше каждый байт брался как отдельный знак, и русские имена
   превращались в «крякозябры». Собираем байты и разбираем их как UTF-8,
   а если это не вышло (старая упаковка) — как однобайтовую кодировку. */
const tarStr = (u, from, len) => {
  const end = Math.min(from + len, u.length);
  let stop = end;
  for (let i = from; i < end; i++) if (u[i] === 0) { stop = i; break; }
  const bytes = u.subarray(from, stop);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (e) { return new TextDecoder('latin1').decode(bytes); }
};

/* Простой tar: 512 байт заголовка на запись, размер записан восьмеричным. */
function readTar(u, opts) {
  const o = opts || {};
  const maxEntries = Number(o.maxEntries) || 400;
  /* Общий запас текста: сборка клиента — это код на полтора мегабайта плюс
     служебные файлы, и раньше запас кончался на первой же такой записи.
     Теперь запаса хватает на всю сборку, а чего не хватит — дочитывается
     по требованию, когда запись открывают. */
  const maxText = Number(o.maxText) || 6000000;
  const maxOne = Number(o.maxOne) || 4000000;
  /* У страниц (html, mhtml) свой запас: снимок веб-страницы бывает в пару
     мегабайт, а показать его можно только целиком. */
  const maxPageOne = Number(o.maxPageOne) || 8000000;
  let leftPage = Number(o.maxPageText) || 8000000;
  if (!u) return null;
  const entries = [];
  let unpacked = 0;
  let left = maxText;
  let at = 0;
  let longName = '';
  let total = 0;
  let whole = false;
  const readEntry = new Map();
  while (at + 512 <= u.length && entries.length < maxEntries) {
    const name0 = longName || tarStr(u, at, 100) || tarStr(u, at + 345, 155);
    longName = '';
    const sizeTxt = tarStr(u, at + 124, 12).replace(/[^0-7]/g, '');
    const size = sizeTxt ? parseInt(sizeTxt, 8) : 0;
    const type = String.fromCharCode(u[at + 156] || 0);
    if (!name0) {
      /* два пустых блока подряд — конец архива */
      if (at + 1024 <= u.length) whole = true;
      break;
    }
    if (type === 'L') {                     /* длинное имя идёт отдельной записью */
      longName = tarStr(u, at + 512, Math.min(size || 0, 4096)).replace(/\0+$/, '');
      at += 512 + Math.ceil(size / 512) * 512;
      continue;
    }
    at += 512;
    if (type === '0' || type === '\0' || type === '') {
      total++;
      unpacked += size;
      const e = { name: name0, size: size };
      const body = u.subarray(at, Math.min(at + size, u.length));
      readEntry.set(name0, body);
      const keepText = left > 0 && isTextName(name0) && size <= maxOne;
      const keepPage = leftPage > 0 && isHtmlName(name0) && size <= maxPageOne;
      if (keepText || keepPage) {
        try {
          const t = textFromBytes(body);
          const room = keepText ? left : leftPage;
          e.text = t.slice(0, room);
          if (keepText) left -= e.text.length; else leftPage -= e.text.length;
        } catch (err) { /* запись не прочиталась — покажем её как есть в перечне */ }
      }
      entries.push(e);
    }
    at += Math.ceil(size / 512) * 512;
  }
  return { entries: entries, unpacked: unpacked, partial: total > entries.length,
    total: total, whole: whole, readEntry: async (nm) => readEntry.get(nm) || null };
}

async function readZip(u, opts) {
  const o = opts || {};
  const maxEntries = Number(o.maxEntries) || 400;
  const maxText = Number(o.maxText) || 6000000;     /* сколько знаков текста берём сразу */
  const maxOne = Number(o.maxOne) || 4000000;       /* сколько знаков берём из одной записи */
  /* У страниц (html, mhtml) свой запас: снимок веб-страницы бывает в пару
     мегабайт, а развернуть его можно только целиком. */
  const maxPageOne = Number(o.maxPageOne) || 8000000;
  let leftPage = Number(o.maxPageText) || 8000000;
  let zip = null;
  try { zip = await JSZip.loadAsync(u); } catch (e) { return null; }
  const names = Object.keys(zip.files || {});
  const files = names.filter((nm) => { const f = zip.files[nm]; return f && !f.dir; });
  const entries = [];
  let unpacked = 0;
  let left = maxText;
  const partial = files.length > maxEntries;        /* перечень длинный — показываем начало */
  for (const nm of files.slice(0, maxEntries)) {
    const f = zip.files[nm];
    const size = Number((f && f._data && f._data.uncompressedSize) || 0);
    unpacked += size;
    const e = { name: nm, size: size };
    const keepText = left > 0 && isTextName(nm) && size <= maxOne;
    const keepPage = leftPage > 0 && isHtmlName(nm) && size <= maxPageOne;
    if (keepText || keepPage) {
      try {
        const t = await f.async('string');
        const room = keepText ? left : leftPage;
        e.text = t.slice(0, room);
        if (keepText) left -= e.text.length; else leftPage -= e.text.length;
      } catch (err) { /* запись не прочиталась — покажем её как есть в перечне */ }
    }
    entries.push(e);
  }
  const out = { entries: entries, unpacked: unpacked, partial: partial, total: files.length };
  /* Целиком ли упаковка: без записи об оглавлении часть байтов потеряна. */
  out.whole = zipWhole(u);
  out.zip = zip;                /* сам архив: из него берём запись по требованию */
  /* Достать одну запись, не выгружая архив целиком. */
  out.readEntry = async (nm) => {
    const f = zip.file(nm);
    return f ? new Uint8Array(await f.async('uint8array')) : null;
  };
  return out;
}

function zipWhole(u) {
  if (u.length < 22) return false;
  const from = Math.max(0, u.length - 66000);
  for (let i = u.length - 22; i >= from; i--) {
    if (u[i] === 0x50 && u[i + 1] === 0x4b && u[i + 2] === 0x05 && u[i + 3] === 0x06) {
      const cdSize = (u[i + 12] | (u[i + 13] << 8) | (u[i + 14] << 16) | (u[i + 15] << 24)) >>> 0;
      const cdOff = (u[i + 16] | (u[i + 17] << 8) | (u[i + 18] << 16) | (u[i + 19] << 24)) >>> 0;
      return cdOff + cdSize <= u.length;
    }
  }
  return false;
}

/* Текст одной записи архива. При разборе текст берётся не у всех записей
   (общий запас не бесконечен), поэтому недостающее дочитываем из самого
   архива — тем же кодом и в облаке, и в беседе. Прочитанное запоминаем:
   второй раз та же запись открывается мгновенно. */
export async function entryTextNow(handle, entry, nm, limit) {
  if (entry && entry.text) return entry.text;
  if (!handle || !handle.readEntry) return '';
  /* Крупную запись в память не тянем вовсе: разбор такой записи в строку —
     это сотни мегабайт, из которых на экран попадёт лишь начало. Браузер
     на этом месте замирает, поэтому лучше честно сказать «крупная». */
  if (entrySize(entry) > ENTRY_TEXT_BYTES) return '';
  let body = null;
  try { body = await handle.readEntry(nm); } catch (e) { return ''; }
  if (!body || !body.length) return '';
  let t = '';
  try { t = textFromBytes(body); } catch (e) { return ''; }
  if (!t) return '';
  const cap = Number(limit) || 4000000;
  if (t.length > cap) t = t.slice(0, cap);
  if (entry) entry.text = t;
  return t;
}

/* ---------- ответ помощника про одну запись ----------

   Помощник отвечает про запись по-разному: иногда называет вид («text»),
   иногда просто кладёт текст в поле. Раньше строка вида была обязательной,
   и на втором ответе запись отвечала «не прочиталась» — хотя текст был на
   руках. Теперь текст берём в любом виде. */
export function pieceTextOf(j) {
  if (!j || typeof j !== 'object') return '';
  if (typeof j.text === 'string' && j.text) return j.text;
  if (typeof j.body === 'string' && j.body) return j.body;
  return '';
}

/* Помощник отвечает быстро, но бывает и так, что ответа нет вовсе — а панель
   всё это время стоит на «Читаем запись…». Поэтому у каждого обращения есть
   отсечка по времени: не дождались — идём другим путём. */
export async function fetchTimed(url, ms, opts) {
  const o = opts || {};
  const ctl = (typeof AbortController === 'function') ? new AbortController() : null;
  const timer = setTimeout(() => { try { if (ctl) ctl.abort(); } catch (e) { } }, Number(ms) || 20000);
  try {
    return await fetch(url, Object.assign({ credentials: 'same-origin' }, o, ctl ? { signal: ctl.signal } : {}));
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchJsonTimed(url, ms, opts) {
  const r = await fetchTimed(url, ms, opts);
  if (!r || !r.ok) return null;
  try { return await r.json(); } catch (e) { return null; }
}

/* Байты по адресу — с отсечкой по времени, которая покрывает и само тело
   ответа, а не только его начало.

   В этом вся разница с публичной ссылкой: она просто ждёт ответа столько,
   сколько нужно, и показывает ход загрузки. Панель же раньше обрывала чтение
   на середине: ответ приходил, начиналось скачивание файла, и оно висело без
   всякого срока — а на экране так и оставалось «Читаем запись…». Теперь у
   всего скачивания есть срок, после которого мы честно говорим, что вышло. */
export async function fetchBytesTimed(url, ms, opts) {
  const o = opts || {};
  const ctl = (typeof AbortController === 'function') ? new AbortController() : null;
  const timer = setTimeout(() => { try { if (ctl) ctl.abort(); } catch (e) { } }, Number(ms) || 90000);
  try {
    const r = await fetch(url, Object.assign({ credentials: 'same-origin' }, o, ctl ? { signal: ctl.signal } : {}));
    if (!r || !r.ok) return null;
    const b = await r.arrayBuffer();
    return (b && b.byteLength) ? b : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- чтение записи из упаковки по частям ----------

   Служба умеет отдавать часть файла, а её перечень записей уже говорит, где
   запись лежит и сколько занимает в сжатом виде. Значит, запись можно взять
   одну — кусками, с показом хода, — вместо того чтобы тянуть в браузер весь
   архив (иногда в сотни мегабайт ради файла в несколько мегабайт). */

/* Байты куска файла. Если служба части не умеет (ответ 200 вместо 206),
   возвращаем ничего: тянуть весь архив ради одной записи мы не станем. */
async function rangeBytes(url, from, to, ms) {
  const ctl = (typeof AbortController === 'function') ? new AbortController() : null;
  const timer = setTimeout(() => { try { if (ctl) ctl.abort(); } catch (e) { } }, Number(ms) || 30000);
  try {
    const r = await fetch(url, {
      headers: { Range: 'bytes=' + from + '-' + to },
      credentials: 'same-origin',
      ...(ctl ? { signal: ctl.signal } : {})
    });
    if (!r || r.status !== 206) {
      try { if (r && r.body && r.body.cancel) r.body.cancel(); } catch (e) { }
      return null;
    }
    const b = new Uint8Array(await r.arrayBuffer());
    return b.length ? b : null;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/* Разжать запись, сжатую обычным способом (deflate). В браузере для этого
   есть своё средство — тянет оно быстро и без сторонних библиотек. */
async function inflateRaw(bytes) {
  if (typeof DecompressionStream !== 'function') return null;
  const kinds = ['deflate-raw', 'deflate'];
  for (let i = 0; i < kinds.length; i++) {
    try {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(kinds[i]));
      const buf = await new Response(stream).arrayBuffer();
      if (buf && buf.byteLength) return new Uint8Array(buf);
    } catch (e) { /* пробуем следующий вид */ }
  }
  return null;
}

/* Сколько всего позволено взять одной записью. */
export const PART_MAX = 48 * 1024 * 1024;

/* Прочитать запись упаковки по частям. Возвращаем её байты или ничего:
   «ничего» значит, что этим путём запись не взять — пусть решают другие. */
export async function readZipEntryByParts(url, rec, opts) {
  const o = opts || {};
  if (!url || !rec) return null;
  const off = Number(rec.off) || 0;
  const csize = Number(rec.csize) || 0;
  const size = Number(rec.size) || 0;
  const method = Number(rec.method);
  const cap = Number(o.maxPart) || PART_MAX;
  /* Запись должна быть сжата понятным способом и не быть исполинской:
     7z, rar и прочие упаковки так не читаются, и обещать это не станем. */
  if (!(csize > 0) || csize > cap) return null;
  if (size && size > cap) return null;
  if (method !== 0 && method !== 8) return null;
  /* Смещение записи в перечне указывает на её заголовок; сами данные идут
     сразу за ним. Заголовок короткий — берём его отдельно. */
  const head = await rangeBytes(url, off, off + 29, o.ms || 30000);
  if (!head || head.length < 30) return null;
  if (!(head[0] === 0x50 && head[1] === 0x4b && head[2] === 3 && head[3] === 4)) return null;
  const nl = head[26] | (head[27] << 8);
  const el = head[28] | (head[29] << 8);
  const start = off + 30 + nl + el;
  /* Данные забираем частями: так видно ход, и страница не держит в памяти
     весь архив. */
  const chunk = Number(o.chunk) || 4 * 1024 * 1024;
  const parts = [];
  let got = 0;
  while (got < csize) {
    const a = start + got;
    const b = Math.min(start + csize - 1, a + chunk - 1);
    const bit = await rangeBytes(url, a, b, o.ms || 30000);
    if (!bit || !bit.length) return null;
    parts.push(bit);
    got += bit.length;
    if (o.onPart) { try { o.onPart(got, csize); } catch (e) { } }
  }
  const all = new Uint8Array(csize);
  let at = 0;
  for (let i = 0; i < parts.length; i++) { all.set(parts[i], at); at += parts[i].length; }
  if (method === 0) return all;
  return await inflateRaw(all);
}

/* ---------- уже загруженная копия записи ----------

   Если запись уже показывали, её содержимое у нас в руках. Скачивание берёт
   именно эту копию: ходить в службу второй раз и тянуть тот же файл заново
   незачем — человек уже видел этот файл на экране. */
const entryCopies = new Map();
const COPY_KEEP = 4;
const COPY_MAX = 24 * 1024 * 1024;     /* больше этого копию не держим */
const copyKey = (nm, size) => String(nm) + '\u0000' + String(size || 0);

export function keepEntryCopy(nm, data, size) {
  if (!nm || data === null || data === undefined) return;
  const key = copyKey(nm, size);
  if (entryCopies.has(key)) entryCopies.delete(key);
  entryCopies.set(key, data);
  while (entryCopies.size > COPY_KEEP) {
    const first = entryCopies.keys().next();
    if (first.done) break;
    entryCopies.delete(first.value);
  }
}

/* Сохранить уже загруженную копию записи. true — копия была и ушла к человеку. */
export function saveEntryCopy(nm, fileName, size) {
  const data = entryCopies.get(copyKey(nm, size));
  if (data === null || data === undefined) return false;
  let blob = null;
  try {
    blob = (typeof data === 'string')
      ? new Blob([data], { type: 'text/plain;charset=utf-8' })
      : new Blob([data], { type: 'application/octet-stream' });
  } catch (e) { return false; }
  try {
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = fileName || 'запись';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(href); } catch (e) { } }, 8000);
    return true;
  } catch (e) { return false; }
}

/* Запись из перечня по её имени внутри архива. */
function entryFor(entries, nm) {
  const list = entries || [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] && String(list[i].name) === String(nm)) return list[i];
  }
  return null;
}

/* Перечень записей пришёл от помощника, а самого архива у нас нет — и запись
   берём у него же, по одной. Если помощник молчит или отвечает «нельзя»,
   достаём запись из самого архива, взятого в браузер: тем же общим разбором,
   что и в облаке. Так запись открывается одинаково везде, а не только по
   публичной ссылке. */
export function serverArc(opts) {
  const o = opts || {};
  const entries = o.entries || [];
  const enc = (t) => new TextEncoder().encode(t);
  let self = null;
  let selfTried = false;
  /* Записи, взятые целиком: так скачивание знает, что у него на руках готовая
     копия, а не обрывок. */
  const fullNames = new Set();
  async function selfEntry() {
    if (self || selfTried || !o.selfUrl) return self;
    selfTried = true;
    /* Скачиваем архив со сроком, который покрывает и тело ответа: иначе
       чтение повисает на середине и панель стоит на «Читаем запись…». */
    const buf = await fetchBytesTimed(o.selfUrl, Number(o.selfMs) || 90000);
    const max = Number(o.maxSelf) || 64 * 1024 * 1024;
    if (!buf || buf.byteLength > max || !looksArchive(buf)) return null;
    /* Неполный архив не разбираем: у обрезанной упаковки нет конца, и разбор
       ждёт остатка вечно — именно из-за этого панель застывала на «Читаем
       запись…». Знаем заявленный размер — сверяемся с ним. */
    const want = Number(o.size) || 0;
    if (want && buf.byteLength < want * 0.98) return null;
    /* И у самого разбора есть срок: каким бы ни был архив, ждать его вечно
       в панели нельзя. */
    try {
      self = await Promise.race([
        readArchive(buf, o.arcOpts || {}),
        new Promise((done) => setTimeout(() => done(null), Number(o.readMs) || 45000))
      ]);
    } catch (e) { self = null; }
    if (!self || !self.entries || !self.entries.length) self = null;
    return self;
  }
  return {
    entries: entries, unpacked: o.unpacked || 0, partial: !!o.partial,
    whole: o.whole === undefined ? !o.partial : !!o.whole, byServer: true,
    readEntry: async (nm) => {
      const j = await fetchJsonTimed(o.pieceUrl(nm), Number(o.pieceMs) || 20000);
      const t = pieceTextOf(j);
      if (t) return enc(t);
      /* Помощник читать запись отказался. Тогда берём её из самого архива —
         но не целиком, а только эту запись, по частям: тот же адрес архива,
         по которому идёт показ, отдаёт любую его часть. Перечень записей уже
         содержит всё нужное: где запись лежит и сколько занимает. */
      const rec = entryFor(o.entries, nm);
      if (rec && o.selfUrl) {
        const byParts = await readZipEntryByParts(o.selfUrl, rec, {
          onPart: o.onPart,
          maxPart: o.maxPart,
          ms: Number(o.partMs) || 30000
        });
        if (byParts && byParts.length) {
          fullNames.add(String(nm));
          return byParts;
        }
      }
      const mine = await selfEntry();
      if (mine && mine.readEntry) {
        try { return await mine.readEntry(nm); } catch (e) { return null; }
      }
      return null;
    },
    full: (nm) => fullNames.has(String(nm)),
    entryUrl: o.entryUrl ? (nm) => o.entryUrl(nm) : undefined,
    /* Готовый свой разбор архива — снаружи видно, что файл уже взят целиком. */
    local: () => self
  };
}

/* ---------- запись внутри архива ----------

   Как показывать запись, решают её собственные байты, а не имя: имя врёт
   часто. Файл с именем «.tar» нередко оказывается сжатой упаковкой (tar.gz),
   а выгрузка с именем «.txt» — двоичным слепком. Цена ошибки на этом месте
   высока: разбор записи в текст съедает память браузера, и страница, вместо
   того чтобы открыть запись, перестаёт отвечать. */

/* Крупнее этого — текстом не показываем и в строку не разбираем. */
export const ENTRY_TEXT_BYTES = 24 * 1024 * 1024;
/* Крупнее этого — упаковку внутри упаковки не раскрываем. */
export const ENTRY_PACK_BYTES = 64 * 1024 * 1024;

function entrySize(entry) {
  const n = Number((entry && entry.size) || 0);
  return n > 0 ? n : 0;
}

/* Что за запись: упаковка, двоичный слепок, текст или пустая. */
export function entryKind(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || 0);
  if (!u.length) return 'empty';
  if (looksArchive(u)) return 'archive';
  if (looksBinary(u)) return 'binary';
  return 'text';
}

/* Разобрать запись архива для показа. Возвращаем её вид и, если это текст,
   сам текст; если упаковка — разобранный вложенный архив (его перечень
   записей и возможность достать запись оттуда).

   Виды: text — показывать текстом; archive — раскрыть упаковку; binary —
   внутри не текст (показывать нельзя, только скачать); packed — упаковка,
   которая не разобралась; big — крупная, в память не берём; none — не
   прочиталась. */
export async function openArcEntry(handle, entry, nm, opts) {
  const o = opts || {};
  const size = entrySize(entry);
  const textMax = Number(o.textMax) || ENTRY_TEXT_BYTES;
  const packMax = Number(o.packMax) || ENTRY_PACK_BYTES;
  /* Служба помечает записи-текст одним лишь признаком без самого текста —
     такой признак нельзя принимать за содержимое, иначе вместо букв на экран
     попадёт слово «true». */
  if (entry && typeof entry.text === 'string' && entry.text) return { kind: 'text', text: entry.text, size: size };
  if (size && size > packMax) return { kind: 'big', size: size };
  if (!handle || !handle.readEntry) return { kind: 'none', size: size };
  let bytes = null;
  try { bytes = await handle.readEntry(nm); } catch (e) { bytes = null; }
  if (!bytes || !bytes.length) return { kind: 'none', size: size };
  /* Запись уже у нас в руках — придерживаем её: скачивание возьмёт эту же
     копию и в службу за тем же файлом больше не пойдёт. Обрывок не держим. */
  const done = handle.full ? !!handle.full(nm) : true;
  if (done && bytes.length <= COPY_MAX) keepEntryCopy(nm, bytes, size);
  /* Вид записи виден по самим байтам — разбирать её в строку для этого не надо. */
  const k = entryKind(bytes);
  if (k === 'archive') {
    /* Упаковку внутри упаковки раскрываем: именно этого и ждёшь, нажав на
       неё, — а не показа непонятных знаков. */
    let arc = null;
    try { arc = await readArchive(bytes, o); } catch (e) { arc = null; }
    if (arc && arc.entries.length) return { kind: 'archive', arc: arc, size: size };
    return { kind: 'packed', size: size };
  }
  if (k === 'binary') return { kind: 'binary', size: size };
  /* Остался текст — его и берём, но крупную запись в строку не разбираем:
     на экран попадёт лишь начало, а память страницы кончится вся. */
  if (size && size > textMax) return { kind: 'big', size: size };
  const t = textFromBytes(bytes) || '';
  if (!t) return { kind: 'binary', size: size };
  const cap = Number(o.textChars) || 4000000;
  return { kind: 'text', text: t.length > cap ? t.slice(0, cap) : t, size: size };
}

/* Запись архива: чем её показывать — разметкой, кодом или простым текстом. */
export function entryMode(name) {
  if (docKind(name) === 'md') return 'md';
  if (isCodeName(name)) return 'code';
  if (isHtmlName(name)) return 'page';
  return isTextName(name) ? 'text' : 'other';
}

export function renderEntryHtml(text, name) {
  const m = entryMode(name);
  if (m === 'md') return renderMarkdown(text);
  if (m === 'code') return renderCodeFile(text, name);
  return renderPlain(text);
}

/* Целиком ли архив: проверка по байтам — тем же правилом, что и в службе. */
export { zipWhole };

/* ---------- надписи про неполный перечень ----------

   Раньше эта надпись была записана в каждой панели своими словами, и по ней
   было непонятно ни что случилось, ни что делать. Теперь она одна на всех —
   и в облаке, и в беседе, и на странице ссылки: говорим прямо, чего не хватает,
   почему и какую кнопку нажать. */
export function partialListNote(name) {
  return browserPack(name)
    ? 'Показаны не все записи: у крупного архива перечень читается не до конца. Нажмите «Скачать архив в браузер» ниже — тогда появятся все записи.'
    : 'Показаны не все записи: перечень читается не до конца, а тащить такой архив в браузер целиком нельзя. Скачайте файл и откройте его на устройстве.';
}

/* Архив пришёл не целиком: показываем то, что дочитали, и говорим, как взять
   его полностью — если такой архив вообще можно взять в браузер. */
export function partialArchiveNote(name) {
  return browserPack(name)
    ? 'Архив пришёл не целиком, поэтому часть записей может не открыться. Нажмите «Скачать архив в браузер» ниже — он заберёт архив полностью.'
    : 'Архив пришёл не целиком, поэтому часть записей может не открыться. Скачайте файл и откройте его на устройстве.';
}

/* Единое правило для тела панели предпросмотра — в облаке и в беседе одинаково.
   Посередине показываем только одиночную вещь: картинку, подсказку или надпись
   «открываем…». Как только на экране перечень записей архива, содержимое идёт
   сверху обычным потоком: строки стоят рядом, как в списке, и никуда не тянутся. */
export function centerBody({ busy = false, note = '', single = false, list = 0 } = {}) {
  return !list && (busy || !!note || single);
}

/* ---------- Снимок веб-страницы одним файлом (mhtml, mht) ----------

   Такой файл устроен как письмо: сверху служебная обёртка, внутри — сама
   страница и её составные части (картинки, стили). Если показать его как
   есть, на экране будет мусор из служебных строк. Поэтому разворачиваем:
   находим саму страницу, а картинки и стили вшиваем внутрь ссылками прямо
   в файле. Разбор общий — и для отдельного файла, и для записи в архиве, и
   в облаке, и в беседе. */

function bytesToText(bytes, cs) {
  try { return new TextDecoder(cs || 'utf-8').decode(bytes); } catch (e) {}
  try { return new TextDecoder('utf-8').decode(bytes); } catch (e) { return ''; }
}

function binToBytes(bin) {
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i) & 0xff;
  return out;
}

function qpText(s, cs) {
  const src = String(s || '').replace(/=\r?\n/g, '');
  const bytes = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src.charAt(i);
    if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(src.substr(i + 1, 2))) {
      bytes.push(parseInt(src.substr(i + 1, 2), 16));
      i += 2;
    } else if (ch.charCodeAt(0) > 0xff) {
      const u8 = unescape(encodeURIComponent(ch));
      for (let k = 0; k < u8.length; k++) bytes.push(u8.charCodeAt(k) & 0xff);
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return bytesToText(new Uint8Array(bytes), cs);
}

/* Часть письма превращаем в ссылку «data:». */
function mhtmlDataUri(p) {
  if (!p) return '';
  if (p.uri) return p.uri;
  try {
    const raw = p.b64 ? p.data : binToBytes(unescape(encodeURIComponent(p.text || '')));
    let bin = '';
    for (let i = 0; i < raw.length; i++) bin += String.fromCharCode(raw[i]);
    p.uri = 'data:' + (p.ct || 'application/octet-stream') + ';base64,' + btoa(bin);
  } catch (e) { p.uri = ''; }
  return p.uri;
}

function mhtmlText(p, cs) {
  if (!p) return '';
  if (p.text != null) return p.text;
  try { return bytesToText(p.data, cs || p.cs || 'utf-8'); } catch (e) { return ''; }
}

/* Приводим адрес к сравнимому виду: без домена, хвоста и лишних слэшей. */
function mhtmlNorm(u) {
  let s = String(u == null ? '' : u).trim().replace(/^["']|["']$/g, '').replace(/\\/g, '/');
  try { s = decodeURI(s); } catch (e) {}
  try { s = decodeURIComponent(s); } catch (e) {}
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
  s = s.replace(/[?#][\s\S]*$/, '');
  s = s.replace(/^\.\//, '').replace(/\/{2,}/g, '/').replace(/^\/+/, '');
  return s.toLowerCase();
}

/* Снимок одним файлом узнаём и по имени, и по содержимому. */
export function isMhtmlText(text, name) {
  const nm = String(name || '').toLowerCase();
  const e = nm.slice(nm.lastIndexOf('.') + 1).split('?')[0].split('#')[0];
  if (e === 'mhtml' || e === 'mht') return true;
  return /multipart\/related/i.test(String(text || '').slice(0, 4000));
}

/* Пояснение к развёрнутому снимку: получилось — говорим об этом, не
   получилось — так и пишем, показывая исходный текст. */
export function mhtmlNote(ok) {
  return ok
    ? 'Это снимок веб-страницы, сохранённый одним файлом (mhtml): развернул его и вшил картинки и стили внутрь — страница показана как есть.'
    : 'Это снимок веб-страницы, сохранённый одним файлом: его составные части в файл не попали, поэтому страница не рисуется — показываю исходный текст.';
}

/* Разворачиваем снимок в одну самостоятельную страницу. Возвращаем саму
   страницу и число вшитых частей; пустая страница — развернуть не вышло. */
export function mhtmlToHtml(text, fallbackCs) {
  const bm = /boundary\s*=\s*"?([^";\r\n]+)"?/i.exec(String(text || '').slice(0, 8000));
  if (!bm) return { html: '', inlined: 0 };
  const chunks = String(text).split('--' + bm[1]);
  let page = '';
  let pageLoc = '';
  const byFull = {};
  const byBase = {};
  const byCid = {};
  for (const part of chunks) {
    const he = part.search(/\r?\n\r?\n/);
    if (he < 0) continue;
    const head = part.slice(0, he);
    /* Хвост части — строка границы письма. Отрезаем только её в самом конце:
       внутри части такая строка может быть обычным содержимым — например,
       строка оформления, начинающаяся с двух минусов. */
    const body = part.slice(he).replace(/^\r?\n\r?\n/, '')
      .replace(new RegExp('\\r?\\n--' + String(bm[1]).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(--)?[ \\t]*\\r?\\n?[\\s\\S]*$'), '');
    const ct = ((/content-type\s*:\s*([^;\r\n]+)/i.exec(head) || [])[1] || '').trim().toLowerCase();
    const cte = ((/content-transfer-encoding\s*:\s*([^\r\n;]+)/i.exec(head) || [])[1] || '').trim().toLowerCase();
    const cs = ((/charset\s*=\s*"?([^";\r\n]+)"?/i.exec(head) || [])[1] || '').trim() || fallbackCs || 'utf-8';
    const cid = ((/content-id\s*:\s*<([^>]+)>/i.exec(head) || [])[1] || '').trim();
    const loc = ((/content-location\s*:\s*([^\r\n]+)/i.exec(head) || [])[1] || '').trim();
    let textPart = '';
    let item = null;
    if (/base64/.test(cte)) {
      let bin = '';
      try { bin = atob(body.replace(/[^A-Za-z0-9+/=]/g, '')); } catch (e) { bin = ''; }
      const bytes = binToBytes(bin);
      textPart = bytesToText(bytes, cs);
      item = { ct: ct || 'application/octet-stream', data: bytes, b64: true, cs: cs };
    } else if (/quoted-printable/.test(cte)) {
      textPart = qpText(body, cs);
      item = { ct: ct || 'text/plain', text: textPart, b64: false, cs: cs };
    } else {
      try { textPart = decodeURIComponent(escape(body)); } catch (e) { textPart = body; }
      item = { ct: ct || 'text/plain', text: textPart, b64: false, cs: cs };
    }
    if (/^text\/html/.test(ct)) {
      if (!page) { page = textPart; pageLoc = loc; }
      continue;
    }
    if (cid) byCid[cid] = item;
    if (loc) {
      const key = mhtmlNorm(loc);
      if (key && !byFull[key]) byFull[key] = item;
      const base = key.split('/').pop();
      if (base) {
        if (byBase[base] === undefined) byBase[base] = item;
        else if (byBase[base] !== item) byBase[base] = null;
      }
    }
  }
  if (!page) return { html: '', inlined: 0 };
  const pageDir = mhtmlNorm(String(pageLoc).replace(/[^/]*$/, ''));

  const lookup = (ref, baseLoc) => {
    const r = String(ref == null ? '' : ref).trim();
    if (!r || /^data:/i.test(r) || /^cid:/i.test(r) || /^#/.test(r) || /^mailto:/i.test(r) || /^javascript:/i.test(r)) return null;
    const own = baseLoc === undefined ? String(pageLoc) : String(baseLoc || '');
    const cands = [];
    const push = (x) => { if (x && cands.indexOf(x) < 0) cands.push(x); };
    const n = mhtmlNorm(r);
    push(n);
    const dir = mhtmlNorm(own.replace(/[^/]*$/, ''));
    if (dir) push(mhtmlNorm(dir + '/' + n));
    if (pageDir) push(mhtmlNorm(pageDir + '/' + n));
    for (let i = 0; i < cands.length; i++) { if (byFull[cands[i]]) return byFull[cands[i]]; }
    const nb = n.split('/').pop();
    if (nb && byBase[nb]) return byBase[nb];
    return null;
  };

  let inlined = 0;

  const cssOf = (p) => {
    if (p.css != null) return p.css;
    let css = mhtmlText(p, 'utf-8');
    css = String(css || '').replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (all, q, ref) => {
      const got = lookup(ref, p.loc);
      if (!got) return all;
      const uri = mhtmlDataUri(got);
      return uri ? 'url("' + uri + '")' : all;
    });
    p.css = css;
    return css;
  };

  /* Стили из письма вставляем прямо в страницу. */
  page = page.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/stylesheet/i.test(tag)) return tag;
    const m = /href\s*=\s*(["'])([^"']+)\1/i.exec(tag);
    if (!m) return tag;
    const p = lookup(m[2]);
    if (!p || !/text\/css/i.test(p.ct || '')) return tag;
    inlined++;
    return '<style>' + cssOf(p) + '</style>';
  });

  /* Наборы картинок под разный экран. */
  page = page.replace(/(\bsrcset\s*=\s*)(["'])([^"']+)\2/gi, (all, pre, q, val) => {
    const segs = String(val).split(',').map((seg) => {
      const t = seg.trim();
      if (!t) return seg;
      const sp = t.split(/\s+/);
      const p = lookup(sp[0]);
      if (p) {
        const uri = mhtmlDataUri(p);
        if (uri) { sp[0] = uri; inlined++; }
      }
      return sp.join(' ');
    });
    return pre + q + segs.join(', ') + q;
  });

  /* Обычные ссылки на картинки и файлы. */
  page = page.replace(/(\b(?:src|href|poster|background)\s*=\s*)(["'])([^"']+)\2/gi, (all, pre, q, ref) => {
    const p = lookup(ref);
    if (!p) return all;
    const uri = mhtmlDataUri(p);
    if (!uri) return all;
    inlined++;
    return pre + q + uri + q;
  });

  /* Ссылки внутри стилей самой страницы. */
  page = page.replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/gi, (all, q, ref) => {
    const p = lookup(ref);
    if (!p) return all;
    const uri = mhtmlDataUri(p);
    if (!uri) return all;
    inlined++;
    return 'url("' + uri + '")';
  });

  /* Внутренние «cid:» ссылки, если они есть. */
  for (const key in byCid) {
    const uri = mhtmlDataUri(byCid[key]);
    if (!uri) continue;
    const before = page;
    page = page.split('cid:' + key).join(uri);
    page = page.split(encodeURIComponent('cid:' + key)).join(uri);
    if (page !== before) inlined++;
  }

  if (!/charset=/i.test(page.slice(0, 3000))) {
    if (/<head[^>]*>/i.test(page)) page = page.replace(/<head([^>]*)>/i, '<head$1><meta charset="utf-8">');
    else page = '<meta charset="utf-8">' + page;
  }
  return { html: page, inlined: inlined };
}

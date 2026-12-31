/* ============================================================
   Слой данных.
   Мы на том же адресе, что и сам сайт, поэтому все запросы идут
   по обычным относительным путям и с теми же куками, что у сайта:
   вход в аккаунт подхватывается сам, пароли нигде не хранятся.
   ============================================================ */

import { DEMO_FILES, DEMO_QUOTA, DEMO_USER, DEMO_SEARCH, DEMO_TRASH } from './demo.js';
import { parseAnswer, mergeFiles, dedupeGroups, fileGroupsFromEvent, kindOf } from './aiAttach.js';
import { md5hex, crc32 } from './hash.js';

let demoToggle = false;
export function setDemo(v) { demoToggle = !!v; }
export function isDemo() { return demoToggle; }

/* ---------- замеры времени ----------
   Отметки нужны только чтобы понимать, где уходит время. Список короткий,
   старые отметки вытесняются: сам замер расти в памяти не должен.
   Поведение страницы не меняется: пометки только читают время и пишут
   строку в консоль. Отключить вывод можно пометкой __timingsQuiet. */
const TM_MAX = 400;
const tm = [];
export function mark(name, ms, info) {
  try {
    const rec = Object.assign({ этап: name, мс: Math.round(ms) }, info || {});
    tm.push(rec);
    if (tm.length > TM_MAX) tm.splice(0, tm.length - TM_MAX);
    if (typeof window !== 'undefined') {
      if (!window.__timings) window.__timings = tm;
      if (!window.__timingsQuiet) console.log('[замер]', JSON.stringify(rec));
    }
  } catch (e) { /* замер не должен мешать работе */ }
}

const enc = (o) => Object.keys(o)
  .filter((k) => o[k] !== undefined && o[k] !== null)
  .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(o[k]))
  .join('&');

async function call(path, params, opts) {
  const url = path + (params ? '?' + enc(params) : '');
  const t0 = Date.now();
  tlog('запрос к облаку:', url.slice(0, 160));
  let res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  /* Код 503 — не поломка, а короткая передышка службы: когда просьб
     становится слишком много сразу, она на миг перестаёт отвечать и
     просит повторить. Повторяем один раз после небольшой паузы, чтобы
     человек не видел отказа списка файлов из-за случайной волны. */
  if (res.status === 503) {
    tlog('служба на миг занята, повторяю просьбу:', url.slice(0, 120));
    await new Promise((r) => setTimeout(r, 1500));
    res = await fetch(url, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
  }
  if (!res.ok) {
    tlog('отказ', res.status, 'за', Date.now() - t0, 'мс', url.slice(0, 120));
    throw new Error(res.status === 503
      ? 'Облако на минуту занято — повторите через пару секунд'
      : 'Сервер ответил кодом ' + res.status);
  }
  tlog('ответ получен за', Date.now() - t0, 'мс', url.slice(0, 120));
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); }
  catch (e) { throw new Error('Ответ сервера не разобрать (возможно, нужно войти в аккаунт)'); }
  /* Некоторым вызовам мало данных: нужно ещё знать, отдал ли наш сервер
     готовую копию или сходил в удалённый аккаунт. Об этом он сообщает той же
     пометкой, что и у файлов ответов. */
  if (opts && opts.head) {
    let where = '';
    try { where = String(res.headers.get('X-Cache-Status') || '').toUpperCase(); } catch (e) { where = ''; }
    /* Служил ли ответ из копии самого браузера: у такой отдачи нет передачи
       по сети (transferSize 0, а тело при этом есть). */
    let fromDevice = false;
    try {
      const abs = new URL(url, location.href).href;
      const es = performance.getEntriesByName(abs, 'resource');
      const e = es.length ? es[es.length - 1] : null;
      if (e && e.transferSize === 0 && e.decodedBodySize > 0) fromDevice = true;
    } catch (e) { fromDevice = false; }
    return { data: data, cacheStatus: where, мс: Date.now() - t0, байт: text.length, fromDevice: fromDevice };
  }
  return data;
}

/* ---------- ключ запроса, который сайт вкладывает в страницу ---------- */
export async function token() {
  return (await pageKeys()).bdstoken;
}

/* Внешние адреса файлов и превью отдаём своим путём, чтобы они открывались
   и без прямого выхода в интернет — так же, как это делает сайт. */
function b64u(x) { try { return btoa(unescape(encodeURIComponent(String(x)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); } catch (e) { return ''; } }
export function tlog(...a) {
  try { console.log('%c[облако]', 'color:#2b8a3e;font-weight:bold', ...a); } catch (e) { /* тихо */ }
}
export function toLocal(u) {
  const s = String(u || '');
  if (!/^https?:\/\//i.test(s)) return s;
  let h = '';
  try { h = new URL(s, location.href).host; if (h === location.host) return s; } catch (e) { /* необязательно */ }
  if (/^storage\.googleapis\.com$/i.test(h)) return s.replace(/^https?:\/\/[^/]+/i, '/tbfiles');
  const via = '/tbview/file?u=' + b64u(s);
  tlog('внешний адрес файла отдаю через службу:', h, '→', via.slice(0, 70) + '…');
  return via;
}

/* Адрес для ПОКАЗА картинки, видео или звука. Раньше такие байты брались
   прямо с узлов раздачи — и адрес хранилища оказывался в самой странице
   (его видно "скопировать ссылку на изображение"). Теперь и показ идёт
   через нашу службу: в разметке и в запросах страницы адресов хранилища
   нет вовсе. Файл служба держит у себя и отдаёт нужный кусок. */
export function toLocalMedia(u) {
  const s = String(u || '');
  /* Уже наш путь — так и оставляем. */
  if (s.indexOf('/tbfiles') === 0) return s;
  if (!/^https?:\/\//i.test(s)) return s;
  let h = '';
  try { h = new URL(s, location.href).host; if (h === location.host) return s; } catch (e) { /* необязательно */ }
  return toLocal(s);
}

/* Вложение беседы: если служба уже отдала свой внешний адрес хранилища —
   показываем его напрямую, иначе ведём обычным относительным путём. */
export function directUrl(u) {
  const real = realUrl(u);
  const s = String(u || '');
  try {
    if (/^https?:\/\//i.test(real) && /^storage\.googleapis\.com$/i.test(new URL(real, location.href).host)) return real;
  } catch (e) { /* пойдём обычным путём */ }
  return toLocal(s);
}

/* Байты вложения: подписанный внешний адрес годится напрямую, без службы. */
export function directBlob(raw, name, entry, dl) {
  const d = String(realUrl(raw) || '');
  try {
    if (!dl && /^https?:\/\//i.test(d)) {
      const h = new URL(d, location.href).host;
      if (/^storage\.googleapis\.com$/i.test(h) || /X-Goog-Signature/i.test(d)) return d;
    }
  } catch (e) { /* пойдём обычным путём */ }
  return blobUrl(raw, name, entry, dl);
}

/* Для показа (картинка, видео, звук, документ) берём прямой адрес, для
   прочего — службу: так открываются и свои файлы, и вложения ответов. */
export function directBlobKind(raw, name, entry, dl, kind) {
  const s = String(kind || '');
  return s === 'image' || s === 'video' || s === 'audio' || s === 'pdf' ? directBlob(raw, name, entry, dl) : blobUrl(raw, name, entry, dl);
}

/* ---------- чтение ---------- */
export async function list(dir, opt = {}) {
  if (demoToggle) return await demoList(dir, opt);
  const q = Object.assign({ dir: dir || '/', page: 1, num: 200, order: 'time', desc: 1, showempty: 0, web: 1 }, opt);
  const data = await call('/api/list', q);
  if (data && Array.isArray(data.list)) return data.list;
  if (data && Array.isArray(data.info)) return data.info;   // некоторые разделы отвечают полем info
  if (data && data.errno === 0) return [];
  throw new Error(errText(data));
}

export async function search(key, opt = {}) {
  if (demoToggle) return DEMO_SEARCH(key);
  const q = Object.assign({ key, dir: '/', page: 1, num: 200, recursion: 1, web: 1 }, opt);
  const data = await call('/api/search', q);
  if (data && Array.isArray(data.list)) return data.list;
  if (data && Array.isArray(data.info)) return data.info;
  if (data && data.errno === 0) return [];
  throw new Error(errText(data));
}

export async function favorites(opt = {}) {
  if (demoToggle) return DEMO_FILES['/избранное'] || [];
  /* У избранного своя сортировка: на просьбу «сначала новые» служба отвечает
     «ошибка 2» и список выглядит сломанным. Спрашиваем без неё — порядок
     служба задаёт сама. */
  const q = Object.assign({ page: 1, num: 200, web: 1 }, opt);
  const data = await call('/api/favor/list', q);
  if (data && Array.isArray(data.list)) return data.list;
  if (data && data.errno === 0) return [];
  throw new Error(errText(data));
}

/* ---------- корзина ----------
   Удалённые объекты лежат в корзине десять дней: их видно списком, можно
   вернуть на прежние места или убрать окончательно. Ответы читаем сырыми,
   поэтому вместо общей фразы видно настоящую причину отказа. */
export async function recycleList(opt = {}) {
  if (demoToggle) return DEMO_TRASH.map((x) => Object.assign({}, x));
  const q = Object.assign({ dir: '/', page: 1, num: 200, order: 'time', desc: 1, web: 1 }, opt);
  const data = await call('/api/recycle/list', q);
  if (data && Array.isArray(data.list)) return data.list;
  if (data && data.errno === 0) return [];
  throw new Error(errText(data));
}

/* Отказ корзины с понятной причиной: служба просит подтвердить вход, отдала
   код ответа или короткое служебное слово (например, что запрос собран не
   так). */
function recycleFail(o) {
  const msg = String((o && (o.errmsg || o.error_msg || o.message)) || '').trim();
  const code = o && (o.errno || o.error_code);
  const need = /need[ _]?verify/i.test(msg) || String(code) === '450016';
  const rus = /[а-яё]/i.test(msg);
  const tail = msg && !rus ? ' (' + msg + ')' : (msg ? ': ' + msg : '');
  const e = new Error(need
    ? 'Облако просит подтвердить, что это вы: проверка безопасности не пропустила действие. Подождите пару минут и повторите.'
    : ('Корзина не приняла действие' + (code ? ' (код ' + code + ')' : '') + tail + '.'));
  e.errno = code; e.needVerify = need;
  return e;
}

/* Одно обращение к корзине: возврат или окончательная уборка. Отпечатки
   объектов служба ждёт числами — в кавычках она отвечает «запрос собран не
   так», поэтому переводим их в числа сами. Служба отвечает списком тех, кого
   принять не удалось, — считаем удачных. */
async function recycleCall(opera, fsIds) {
  const ids = (fsIds || [])
    .map((x) => String(x == null ? '' : x).trim())
    .filter(Boolean)
    .map((x) => (/^\d+$/.test(x) ? Number(x) : x));
  if (!ids.length) return 0;
  const sig = await keyParams();
  const r = await rawPost('/api/recycle/' + opera + '?' + enc(sig), { fidlist: JSON.stringify(ids) });
  if (!r.ok) {
    const e = new Error(r.status === 0
      ? 'Связь с облаком оборвалась — попробуйте ещё раз.'
      : (r.status >= 500
        ? 'Облако сейчас не принимает действие (ответ ' + r.status + '). Часто так отвечает защита от частых действий: подождите пару минут и повторите.'
        : 'Служба облака ответила неожиданно (ответ ' + r.status + '). Попробуйте ещё раз.'));
    e.status = r.status;
    throw e;
  }
  if (r.out.errno) throw recycleFail(r.out);
  const bad = (r.out.faillist || []).filter(Boolean).length;
  return ids.length - bad;
}

/* Вернуть объекты из корзины на прежние места. */
export function recycleRestore(fsIds) { return recycleCall('restore', fsIds); }

/* Убрать из корзины окончательно: вернуть их уже нельзя. */
export function recycleDrop(fsIds) { return recycleCall('delete', fsIds); }

export async function quota() {
  if (demoToggle) return DEMO_QUOTA;
  const data = await call('/api/quota', { checkexpire: 1, checkfree: 1 });
  if (!data || data.errno !== 0) throw new Error(errText(data));
  const used = num(data.used), total = num(data.total);
  return { used, total, free: total - used };
}

export async function user() {
  if (demoToggle) return DEMO_USER;
  const data = await call('/api/home/info', {});
  if (data && data.errno === 0) {
    const d = data.data || data.info || data;
    return {
      name: d.name || d.username || d.baidu_name || d.netdisk_name || 'Мой аккаунт',
      photo: d.photo || d.avatar_url || '',
      vip: !!(d.vip_name || d.is_vip)
    };
  }
  throw new Error(errText(data));
}

/* ссылка на скачивание конкретного файла */

/* Адрес файла служба выдаёт свой при каждом запросе, и выпрашивать его заново
   — это лишняя заминка в целую секунду. Показ файла и его скачивание должны
   идти по одному и тому же адресу: тогда второй раз в облако не ходим, а уже
   загруженные байты окно берёт из своей памяти. Держим адрес недолго —
   подпись в нём живёт ограниченное время. */
const LINK_KEEP_MS = 4 * 60 * 1000;
const linkKeep = new Map();

/* Уже выправленный адрес файла — если он свежий, берём его, не спрашивая
   службу. Пусто — значит, спрашивать придётся. */
export function knownLink(fsId) {
  const hit = linkKeep.get(String(fsId || ''));
  if (hit && (Date.now() - hit.at) < LINK_KEEP_MS && hit.url) return hit.url;
  return '';
}

/* Сколько уже живёт сохранённый адрес файла (мс); −1 — сохранённого нет. */
export function linkAge(fsId) {
  const hit = linkKeep.get(String(fsId || ''));
  return (hit && hit.at) ? Math.max(0, Date.now() - hit.at) : -1;
}

/* Забыть сохранённый адрес: следующий вопрос пойдёт в службу заново.
   Нужно, когда прежний адрес не сработал — подпись в нём устарела. */
export function forgetLink(fsId) {
  linkKeep.delete(String(fsId || ''));
}

export async function downloadLink(fsId, f) {
  if (demoToggle) return '#';
  const key = String(fsId || '');
  const kept = knownLink(key);
  if (kept) { if (f) noteLink(f, 'cloud'); return kept; }
  /* Номер файла служба принимает только строкой внутри списка: с числом
     она отвечает пустым списком, и ссылки на файл не появляется. */
  const data = await call('/api/filemetas', { dlink: 1, fsids: JSON.stringify([key]) });
  const first = data && data.info && data.info[0];
  const url = first
    ? (first.dlink || first.dlink_url || (first.dlinks && first.dlinks[0] && first.dlinks[0].dlink) || '')
    : '';
  if (url) linkKeep.set(key, { url: url, at: Date.now() });
  if (url && f) noteLink(f, 'cloud');
  if (first) return url;
  throw new Error(errText(data));
}

/* ---------- преобразование документов на сервере ----------
   Считает преобразование служба облака. Исходник ненадолго уходит во
   временное хранилище (в аккаунт на этом шаге ничего не пишется), а готовый
   файл появляется в облаке — в папке «Format Conversion». Направление
   называется так же, как его зовёт служба; набор направлений зависит от вида
   файла. */
export const CONVERT_MAX = 100 * 1024 * 1024;

const CONVERT = {
  word2pdf:  { label: 'Word → PDF',        from: ['doc', 'docx'] },
  pdf2docx:  { label: 'PDF → Word',        from: ['pdf'] },
  pdf2xlsx:  { label: 'PDF → Excel',       from: ['pdf'] },
  pdf2pptx:  { label: 'PDF → слайды',      from: ['pdf'] },
  excel2pdf: { label: 'Excel → PDF',       from: ['xls', 'xlsx'] },
  ppt2pdf:   { label: 'Презентация → PDF', from: ['ppt', 'pptx'] }
  /* Направление «Картинка → PDF» служба принимает не для всех исходников,
     поэтому в список не попадает — чтобы не было кнопки с ошибкой. */
};

const CONVERT_FOLDER = '/Format Conversion';

/* Какие преобразования доступны для файла с таким расширением. */
export function convertTargets(ext) {
  const e = String(ext || '').toLowerCase();
  const out = [];
  Object.keys(CONVERT).forEach((k) => {
    if (CONVERT[k].from.indexOf(e) >= 0) out.push({ key: k, label: CONVERT[k].label });
  });
  return out;
}

/* Все направления целиком — для страницы «Преобразовать». */
export function convertDirections() {
  return Object.keys(CONVERT).map((k) => ({ key: k, label: CONVERT[k].label, from: CONVERT[k].from.slice() }));
}

function toBytes(b) {
  if (b instanceof Uint8Array) return b;
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  return new Uint8Array(b || 0);
}

async function postQuery(path, params) {
  const url = path + (params ? '?' + enc(params) : '');
  const res = await fetch(url, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'X-Requested-With': 'XMLHttpRequest', Accept: 'application/json' }
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch (e) { return null; }
}

async function postJsonBody(path, obj) {
  const res = await fetch(path, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(obj)
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch (e) { return null; }
}

/* Содержимое личного файла из облака.

   Файл берём через НАШУ службу, а не просьбой к хранилищу напрямую. Дело
   в том, что на прямой запрос «дай файл» хранилище отвечает переходом на
   узел раздачи — а это уже чужой домен. Браузер идёт по такому переходу,
   чужая сторона не разрешает чтение ответа, и запрос обрывается словами
   «Failed to fetch», хотя сам файл цел. Наша служба ходит по переходам
   сама, внутри машины, и отдаёт готовые байты уже со своего адреса —
   поэтому в браузере никаких чужих доменов не остаётся. */
export async function fetchCloudBytes(path) {
  const p = String(path || '');
  const name = p.split('/').filter(Boolean).pop() || 'файл';
  const res = await fetch('/tbview/cloud?' + enc({ path: p, name: name }),
    { credentials: 'same-origin' });
  if (!res.ok) throw new Error('Не удалось прочитать файл из облака');
  const buf = await res.arrayBuffer();
  if (!buf || !buf.byteLength) throw new Error('Не удалось прочитать файл из облака');
  return new Uint8Array(buf);
}

/* Служба преобразования узнаёт файл по отпечатку содержимого, и если точно
   такой же файл уже лежит в облаке, повторную передачу она отклоняет.
   Поэтому у копии файла, взятой из облака, в самом конце стоит служебная
   строка-пометка: сам документ от этого не меняется (пометка идёт после его
   конца, читающие его правила её не учитывают), а отпечаток становится
   новым — и служба принимает файл. */
function stampBytes(bytes) {
  const tail = new TextEncoder().encode('\n%tb' + Date.now().toString(36)
    + Math.random().toString(36).slice(2) + '\n');
  const out = new Uint8Array(bytes.length + tail.length);
  out.set(bytes, 0);
  out.set(tail, bytes.length);
  return out;
}

/* Готовый файл лежит в облаке. Адрес берём из списка папки — так он верен и
   тогда, когда служба дала файлу немного другое имя. */
async function resultPath(folder, baseName, target, fsId) {
  const want = (baseName + '.' + target).toLowerCase();
  let items = [];
  try { items = await list(folder, { num: 300 }); } catch (e) { items = []; }
  const files = (items || []).filter((it) => it && !it.isdir);
  const same = (it) => String((it && (it.fs_id || it.fsid)) || '') === String(fsId || '');
  let hit = fsId ? files.find(same) : null;
  if (!hit) hit = files.find((it) => String(it.server_filename || '').toLowerCase() === want);
  if (!hit) {
    const pref = baseName.toLowerCase() + '.';
    hit = files.filter((it) => String(it.server_filename || '').toLowerCase().indexOf(pref) === 0)
      .sort((a, b) => Number(b.server_time || 0) - Number(a.server_time || 0))[0];
  }
  return hit ? (hit.path || (folder + '/' + hit.server_filename))
    : (folder + '/' + baseName + '.' + target);
}

/* Готовый файл отдаём браузеру: читаем его из облака и сохраняем под понятным
   именем — так его видно и без папки облака. */
export async function saveCloud(path, name) {
  const bytes = await fetchCloudBytes(path);
  const href = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = href;
  a.download = String(name || 'документ');
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 5000);
}

/* Файл уходит во временное хранилище службы: место спрашиваем заново на
   каждую попытку — служба иногда отвечает отказом, и повтор с прежним
   адресом уже не проходит. Возвращает отметку файла для преобразования. */
/* Место во временном хранилище спрашиваем заново на каждую попытку:
   служба то и дело отвечает отказом, а повтор с прежним адресом не
   проходит. Пауза между попытками растёт — короткие частые запросы служба
   как раз и отклоняет, а передышка помогает.
   Возвращает отметку файла для преобразования. */
async function tempUpload(bytes, size, progress) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const pauses = [5000, 12000, 22000, 30000];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    if (attempt) await wait(pauses[Math.min(attempt - 1, pauses.length - 1)]);
    let pre = null;
    try {
      pre = await call('/api/unlogin/precreate', {
        auto_init: 1, size: size, md5: md5hex(bytes), crc32: crc32(bytes), from: 'terascan'
      });
    } catch (e) { continue; }
    if (!pre || pre.errno || !pre.uploadid || !pre.object || !pre.upload_url) continue;
    let rel = '';
    try {
      const u = new URL(pre.upload_url, location.href);
      rel = u.pathname + u.search;
    } catch (e) { continue; }
    const q = enc({ path: '', part: 0, time: Date.now(), object: pre.object });
    let text = '';
    try {
      text = await sendBody(rel + '&' + q, new Blob([bytes]), 'файл',
        (f) => progress(Math.max(1, Math.round(f * 100))));
    } catch (e) { continue; }
    let part = null;
    try { part = JSON.parse(text); } catch (e) { part = null; }
    if (!part || part.error_code || (part.errno && part.errno !== 0)) continue;
    try {
      const made = await postJsonBody(
        '/api/unlogin/create?' + enc({ uploadid: pre.uploadid, object: pre.object, from: 'terascan', rtype: 1 }),
        { part_list: { part_0: part } }
      );
      if (made && made.errno) continue;
    } catch (e) { continue; }
    return pre.object;
  }
  throw new Error('Хранилище службы сейчас перегружено (так бывает волнами) — подождите минуту и повторите, либо отправьте файл с компьютера');
}

/* Преобразовать документ. Способы два: по отпечатку (o.md5) — файл уже в
   облаке, содержимое не трогаем; или по содержимому (o.bytes) — файл
   уходит во временное хранилище. ext — расширение, cnvType — направление,
   onStage/onProgress — для показа хода. Возвращает имя готового файла и
   ссылку на скачивание. */
export async function convertDocument(o) {
  const ext = String(o.ext || '').toLowerCase();
  const baseName = String(o.filename || 'документ').replace(/\.[^./]*$/, '') || 'документ';
  const stage = o.onStage || (() => {});
  const progress = o.onProgress || (() => {});

  let size = Number(o.size) || 0;
  let objectId = '';

  if (o.path) {
    /* Файл из облака: сначала забираем его содержимое к себе, а потом
       передаём службе — она работает только со своей копией файла. */
    stage('download');
    /* Служба узнаёт файл по отпечатку содержимого и точную повторную передачу
       того же файла отклоняет. Поэтому у копии в самом её конце — служебная
       строка: сам документ не меняется (строка идёт после его конца и при
       чтении не учитывается), а отпечаток становится новым, и служба копию
       принимает. Ваш файл в облаке при этом остаётся нетронутым. */
    const got = stampBytes(await fetchCloudBytes(o.path));
    size = got.byteLength;
    if (!size) throw new Error('Пустой файл преобразовать нельзя');
    if (size > CONVERT_MAX) throw new Error('Файл больше 100 МБ — такой не преобразовать');
    stage('upload');
    objectId = await tempUpload(got, size, progress);
  } else {
    const bytes = toBytes(o.bytes);
    size = bytes.byteLength;
    if (!size) throw new Error('Пустой файл преобразовать нельзя');
    if (size > CONVERT_MAX) throw new Error('Файл больше 100 МБ — такой не преобразовать');

    stage('upload');
    try {
      objectId = await tempUpload(bytes, size, progress);
    } catch (e) {
      /* Такой же файл уже лежит в облаке — передаём копию с пометкой. */
      const marked = stampBytes(bytes);
      size = marked.byteLength;
      objectId = await tempUpload(marked, size, progress);
    }
  }

  stage('convert');
  const base = { app_id: 250528, web: 1, channel: 'dubox', clienttype: 0, jsToken: '' };
  const target = o.cnvType.replace(/^.*?2/, '');
  const toPath = CONVERT_FOLDER + '/' + baseName + '.' + target;
  const ask = () => postQuery('/api/convert/create', Object.assign({}, base, {
    cnv_type: o.cnvType, file_size: size, file_type: ext, object: objectId
  }));
  const idOf = (r) => (r && r.errno === 0 && r.data && (r.data.task_id_str || r.data.task_id)) || '';
  const cc = await ask();
  const taskId = idOf(cc);
  if (!taskId) throw new Error((cc && cc.show_msg) || 'Служба отказалась преобразовывать этот файл');

  let fsId = '';
  for (let i = 0; i < 150; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    let q = null;
    try {
      q = await postForm('/api/convert/query?' + enc(base), {
        task_id: taskId, need_upload_pcs: 1, to_path: toPath
      });
    } catch (e) { q = null; }
    const d = (q && q.data) || {};
    if (d.status === 30) { fsId = String(d.str_fsid || d.fsid || ''); break; }
    if (d.status === 20) throw new Error('Преобразование не удалось (файл повреждён или не поддержан)');
  }
  if (!fsId) throw new Error('Преобразование идёт дольше обычного — попробуйте позже');

  const path = await resultPath(CONVERT_FOLDER, baseName, target, fsId);
  return { fs_id: fsId, filename: baseName + '.' + target, path: path };
}

/* ---------- служебное ---------- */
const num = (v) => (typeof v === 'number' ? v : parseInt(v || 0, 10) || 0);

/* Отправка обычной формы — так с сервисом общается и сам сайт. */
async function postForm(path, data) {
  const body = new URLSearchParams();
  Object.keys(data).forEach((k) => {
    const v = data[k];
    if (v !== undefined && v !== null) body.append(k, String(v));
  });
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body
  });
  const text = await res.text();
  let out;
  try { out = JSON.parse(text); } catch (e) { throw new Error('Ответ сервиса не разобрать'); }
  if (out && out.errno && out.errno !== 0) {
    const e = new Error(errText(out));
    e.errno = out.errno;
    e.errmsg = out.errmsg || '';
    throw e;
  }
  return out;
}

/* ---------- загрузка файла с устройства в ваше облако ---------- */

/* Файл кладём в ту же папку, куда его кладёт сам сайт. Шлём частями по 4 МБ —
   так же, как это делает облако при обычной загрузке. */
const UP_DIR = '/Upload';
const UP_MAX = 2 * 1024 * 1024 * 1024;
/* Файл уходит в облако частями. Так передача идёт заметно быстрее (несколько
   частей разом), а при обрыве досылаются только недостающие — на этом же
   держатся «Пауза», «Продолжить» и «Отменить». */
const UP_PART = 4 * 1024 * 1024;
const UP_AT_ONCE = 8;

/* ---------- незаконченная передача живёт до перезагрузки ----------
   Байты файла и то, что уже принято, кладём в хранилище самого браузера:
   если страницу перезагрузят посреди передачи, её можно будет продолжить
   с того же места, а не начинать заново. */
const UPDB = 'cloud.ai.upload';
function idb() {
  return new Promise((res, rej) => {
    if (typeof indexedDB === 'undefined') { rej(new Error('нет хранилища')); return; }
    const rq = indexedDB.open(UPDB, 1);
    rq.onupgradeneeded = () => {
      const db = rq.result;
      if (!db.objectStoreNames.contains('jobs')) db.createObjectStore('jobs', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'id' });
    };
    rq.onsuccess = () => res(rq.result);
    rq.onerror = () => rej(rq.error);
  });
}
/* Забыть прерванную передачу по просьбе человека. */
export function dropPendingUpload(id) { return upDrop(id); }

async function idbPut(store, val) {
  try { const db = await idb(); await new Promise((res, rej) => { const t = db.transaction(store, 'readwrite'); t.objectStore(store).put(val); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); } catch (e) { /* необязательно */ }
}
async function idbGet(store, id) {
  try { const db = await idb(); return await new Promise((res, rej) => { const t = db.transaction(store, 'readonly'); const rq = t.objectStore(store).get(id); rq.onsuccess = () => res(rq.result || null); rq.onerror = () => rej(rq.error); }); } catch (e) { return null; }
}
async function idbDel(store, id) {
  try { const db = await idb(); await new Promise((res, rej) => { const t = db.transaction(store, 'readwrite'); t.objectStore(store).delete(id); t.oncomplete = () => res(); t.onerror = () => rej(t.error); }); } catch (e) { /* необязательно */ }
}
async function upSaveMeta(rec) { const m = Object.assign({}, rec); delete m.blob; await idbPut('jobs', m); }
function upSaveBlob(id, blob) { return idbPut('blobs', { id: id, blob: blob }); }
async function upDrop(id) { await idbDel('jobs', id); await idbDel('blobs', id); }

/* Незаконченные передачи, которые можно продолжить после перезагрузки. */
export async function pendingUploads() {
  let jobs = [];
  try { const db = await idb(); jobs = await new Promise((res, rej) => { const t = db.transaction('jobs', 'readonly'); const rq = t.objectStore('jobs').getAll(); rq.onsuccess = () => res(rq.result || []); rq.onerror = () => rej(rq.error); }); } catch (e) { return []; }
  const out = [];
  for (let i = 0; i < jobs.length; i++) {
    const b = await idbGet('blobs', jobs[i].id);
    if (b && b.blob) { const r = jobs[i]; r.blob = b.blob; out.push(r); } else { upDrop(jobs[i].id); }
  }
  return out;
}

/* Облако подписывает каждый свой запрос ключами со страницы. Без них проверка
   безопасности отвечает «need verify» и загрузка не проходит. */
let keysCache = null;
function decodeOnce(s) { try { return decodeURIComponent(String(s == null ? '' : s)); } catch (e) { return String(s == null ? '' : s); } }
/* Ключ на странице лежит внутри маленькой функции и закодирован: сперва
   раскодируем, потом достаём сам ключ — иначе выйдет «need verify». */
function pickKey(html, name) {
  const m = html.match(new RegExp('"' + name + '":"([^"]+)"'))
    || html.match(new RegExp(name + "['\"]?\\s*[:=]\\s*['\"]([^'\"]+)", 'i'));
  const v = m ? decodeOnce(m[1]) : '';
  const inner = v.match(/fn\(\s*["']([0-9A-Fa-f]{32,})["']\s*\)/) || v.match(/["']([0-9A-Fa-f]{32,})["']/);
  if (inner) return inner[1];
  if (/^[0-9A-Fa-f]{32,}$/.test(v)) return v;
  const bare = html.match(/[0-9A-Fa-f]{96,}/);
  return bare ? bare[0] : v;
}
async function pageKeys() {
  if (keysCache) return keysCache;
  keysCache = { bdstoken: '', jsToken: '', pcftoken: '' };
  try {
    for (const page of ['/russian/main', '/main', '/']) {
      const res = await fetch(page, { credentials: 'same-origin' });
      if (!res.ok) continue;
      const html = await res.text();
      const k = {
        bdstoken: pickKey(html, 'bdstoken'),
        jsToken: pickKey(html, 'jsToken'),
        pcftoken: pickKey(html, 'pcftoken')
      };
      if (k.bdstoken || k.jsToken) { keysCache = k; break; }
    }
  } catch (e) { /* ключи остаются пустыми */ }
  return keysCache;
}

function cookieOf(name) {
  try {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  } catch (e) { return ''; }
}

/* Общие подписи запроса — те же, что сайт добавляет к каждой отправке. */
async function keyParams() {
  const k = await pageKeys();
  const out = {
    app_id: 250528, web: 1, channel: 'dubox', clienttype: 0,
    jsToken: k.jsToken || '', bdstoken: k.bdstoken || ''
  };
  const dev = cookieOf('browserid');
  if (dev) out.devuid = dev;
  return out;
}

function upName(name) {
  let s = String(name || 'файл').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim();
  if (!s) s = 'файл';
  if (s.length > 120) {
    const d = s.lastIndexOf('.');
    s = (d > 0 && d > 100) ? s.slice(0, 100) + s.slice(d) : s.slice(0, 120);
  }
  return s;
}

function upFail(o) {
  const msg = (o && (o.errmsg || o.error_msg || o.message)) || '';
  const code = o && (o.errno || o.error_code);
  const need = /need[ _]?verify/i.test(msg) || String(code) === '4000023';
  const e = new Error(need
    ? 'Облако просит подтвердить вход — проверка безопасности не пропустила загрузку.'
    : (msg || ('Файл не принялся (код ' + (code || '?') + ')')));
  e.errno = code; e.needVerify = need;
  return e;
}

/* Небольшие запросы к сервису загрузки: сначала обычной формой, при отказе — телом JSON. */
async function postApi(path, fields) {
  const body = new URLSearchParams();
  Object.keys(fields).forEach((k) => {
    const v = fields[k];
    if (v !== undefined && v !== null) body.append(k, format(fields[k]));
  });
  let out = null;
  try {
    const res = await fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
      body
    });
    out = JSON.parse(await res.text());
  } catch (e) { out = null; }
  if (out && (('errno' in out) || ('error_code' in out) || ('fs_id' in out) || ('uploadid' in out))) return out;
  try {
    const res2 = await fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(fields)
    });
    return JSON.parse(await res2.text());
  } catch (e) {
    throw new Error('Сервис загрузки ответил неожиданно — попробуйте ещё раз');
  }
}

function format(v) {
  if (v === true) return '1';
  if (v === false) return '0';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

/* Ошибка «остановились по просьбе человека» — это не сбой службы, поэтому
   показываем её отдельно: «Отменить» и «Пауза» не должны выглядеть поломкой. */
function stopErr() { const e = new Error('Передача остановлена'); e.stopped = true; return e; }
function isStop(e) { return !!(e && (e.stopped || e.cancelled)); }

/* Отправка части файла в облако. Тело собираем сами: проверка службы принимает
   такую передачу стабильно, а браузерная сборка формы у неё то и дело не
   проходит. Идём через обычную передачу, а не запрос чтения: только так видно,
   сколько байт уже ушло, и передачу можно оборвать на полпути. */
function sendBody(url, blob, name, onProgress, ctl) {
  return new Promise((resolve, reject) => {
    const bd = '----tb' + Date.now().toString(16) + Math.random().toString(16).slice(2, 10);
    let safe = String(name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '_').trim();
    if (!safe) safe = 'file';
    const head = '--' + bd + '\r\nContent-Disposition: form-data; name="file"; filename="' + safe +
      '"\r\nContent-Type: application/octet-stream\r\n\r\n';
    const tail = '\r\n--' + bd + '--\r\n';
    const body = new Blob([head, blob, tail]);
    const x = new XMLHttpRequest();
    if (ctl && ctl.live) ctl.live.add(x);
    const fin = (fn, arg) => { if (ctl && ctl.live) ctl.live.delete(x); fn(arg); };
    x.open('POST', url, true);
    x.withCredentials = true;
    x.upload.onprogress = (e) => {
      if (onProgress && e.lengthComputable && e.total) onProgress(e.loaded / e.total);
    };
    x.onerror = () => fin(reject, new Error('Связь с облаком оборвалась — попробуйте ещё раз'));
    x.onabort = () => fin(reject, stopErr());
    x.onload = () => fin(resolve, x.responseText);
    x.setRequestHeader('Content-Type', 'multipart/form-data; boundary=' + bd);
    x.send(body);
  });
}

function cutLive(ctl) { (ctl.live || []).forEach((x) => { try { x.abort(); } catch (e) { /* уже закрыт */ } }); }
function wakeUp(ctl) { if (ctl.wake) { const w = ctl.wake; ctl.wake = null; w(); } }
function stageSay(ctl, what, info) { if (ctl && ctl.stage) { try { ctl.stage(what, info); } catch (e) { /* показ не мешать */ } } }
function hold(ctl) { return new Promise((res) => { ctl.wake = res; }); }

/* Загрузка одного файла: место под файл -> части -> закрепление в облаке.
   Эту же дорожку использует и преобразование: файл с устройства сперва
   кладётся в облако, а дальше берётся по отпечатку.

   Возвращаем «пульт»: им можно поставить передачу на паузу, продолжить её
   или отменить совсем. И беседа, и облако работают с ним — поэтому кнопки
   появляются в обоих местах от одной правки. */
export function uploadFileJob(file, onProgress, dirOverride, restore) {
  const ctl = { live: new Set(), cancelled: false, paused: false, wake: null, stage: null, dropId: null };
  const job = {
    cancel() { ctl.cancelled = true; ctl.paused = false; cutLive(ctl); wakeUp(ctl); if (ctl.dropId) { try { upDrop(ctl.dropId); } catch (e) { /* необязательно */ } } },
    pause() { if (ctl.cancelled) return; ctl.paused = true; cutLive(ctl); },
    resume() { if (ctl.cancelled) return; ctl.paused = false; wakeUp(ctl); },
    isPaused() { return ctl.paused; },
    isStopped() { return ctl.cancelled; },
    onStage(fn) { ctl.stage = fn; },
    promise: null
  };
  job.promise = uploadCore(file && file.name, file, (file && file.size) || 0, onProgress, dirOverride, ctl, restore);
  return job;
}

export async function uploadFile(file, onProgress, dirOverride) {
  return uploadFileJob(file, onProgress, dirOverride).promise;
}

/* Прерванную перезагрузкой передачу можно продолжить: берём её запись из
   хранилища самого браузера и досылаем только недостающие части. */
export function resumeUploadJob(rec, onProgress) {
  const file = { name: (rec && rec.name) || 'файл', size: (rec && rec.size) || 0 };
  return uploadFileJob(file, onProgress, null, rec);
}

async function uploadCore(rawName, blob, size, onProgress, dirOverride, ctl, restore) {
  ctl = ctl || { live: new Set(), cancelled: false, paused: false, dropId: null };
  const name = upName(rawName);
  /* Продолжаем прерванную передачу: сами байты лежат в хранилище браузера,
     берём их оттуда — иначе слать будет нечего. */
  if (restore) {
    let rb = restore.blob;
    if (!rb && restore.id) { try { const b = await idbGet('blobs', restore.id); rb = b && b.blob; } catch (e) { /* необязательно */ } }
    if (rb) { blob = rb; size = blob.size || size; }
  }
  if (!size) throw new Error('Пустой файл загрузить нельзя');
  if (size > UP_MAX) throw new Error('Файл больше 2 ГБ — такой не загрузить');
  if (ctl.cancelled) throw stopErr();

  /* Байты кладём в хранилище браузера ещё до отправки: если страницу
     перезагрузят даже на подготовке, файл не потеряется. */
  ctl.dropId = ctl.dropId || ('u' + Date.now() + '-' + Math.random().toString(16).slice(2, 8));
  if (!restore) upSaveBlob(ctl.dropId, blob);

  const sig = await keyParams();

  let upTo, path, dir, uploadid = '', upSign = 0;
  let parts = [];
  let blockList = [];

  if (restore && restore.path && Array.isArray(restore.blockList) && restore.blockList.length) {
    /* Продолжаем прерванную передачу: путь, номер и отпечатки уже сохранены. */
    ctl.dropId = restore.id || ctl.dropId;
    upTo = String(restore.dir || UP_DIR).replace(/\/+$/g, '');
    path = String(restore.path);
    dir = path.slice(0, path.lastIndexOf('/') + 1);
    uploadid = String(restore.uploadid || '');
    upSign = restore.uploadsign || 0;
    blockList = restore.blockList.slice();
    const doneSet = {};
    (restore.done || []).forEach((i) => { doneSet[Number(i)] = true; });
    let at = 0;
    for (let i = 0; i < blockList.length; i++) {
      const len = Math.min(UP_PART, size - at);
      parts.push({ at: at, len: len, md5: blockList[i], done: !!doneSet[i], got: 0, tries: 0, busy: false });
      at += len;
    }
    stageSay(ctl, 'hash');
    if (onProgress) {
      let base = 0;
      for (let i = 0; i < parts.length; i++) if (parts[i].done) base += parts[i].len;
      onProgress(8 + Math.round((base / size) * 90));
    }
    stageSay(ctl, 'upload', { done: parts.filter((p) => p.done).length, total: parts.length });
  } else {
    /* Куда класть: без указания — в папку загрузок (так делает сам сайт),
       с указанием — в ту папку, которая открыта сейчас. Хвостовую черту в
       пути убираем, иначе получится двойная. */
    upTo = (dirOverride === undefined || dirOverride === null) ? UP_DIR : String(dirOverride);
    upTo = upTo.replace(/\/+$/g, '');
    path = upTo + '/' + name;
    dir = path.slice(0, path.lastIndexOf('/') + 1);

    /* Сперва считаем отпечаток каждой части: служба спрашивает их ещё при
       подготовке места и по ним понимает, тот же это файл, что уже лежит в
       облаке (тогда передавать ничего не нужно). */
    stageSay(ctl, 'hash');
    for (let at = 0; at < size; at += UP_PART) {
      const len = Math.min(UP_PART, size - at);
      if (ctl.cancelled) throw stopErr();
      while (ctl.paused) { await hold(ctl); if (ctl.cancelled) throw stopErr(); }
      const bytes = new Uint8Array(await blob.slice(at, at + len).arrayBuffer());
      const md5 = md5hex(bytes);
      parts.push({ at: at, len: len, md5: md5, done: false, got: 0, tries: 0, busy: false });
      blockList.push(md5);
      if (onProgress) onProgress(Math.round(((at + len) / size) * 8));
    }

    const pre = await postApi('/api/precreate?' + enc(sig), {
      path: path, size: size, isdir: 0, autoinit: 1, target_path: dir,
      local_mtime: Math.floor(Date.now() / 1000),
      block_list: JSON.stringify(blockList),
      file_limit_switch_v34: true
    });
    if (pre && pre.errno) throw upFail(pre);

    /* Такой же файл уже был в облаке — его отдали сразу, передавать нечего. */
    if (pre && !pre.uploadid && (pre.fs_id || pre.file_id)) {
      if (onProgress) onProgress(100);
      return { fs_id: String(pre.fs_id || pre.file_id), server_filename: name, size: size, md5: pre.md5 || '' };
    }

    uploadid = (pre && (pre.uploadid !== undefined ? pre.uploadid : pre.upload_id)) || '';
    upSign = (pre && (pre.uploadsign !== undefined ? pre.uploadsign : pre.upload_sign)) || 0;
  }

  /* Запоминаем незаконченную передачу: если страницу перезагрузят посреди
     неё, её можно будет продолжить с того же места, а не начинать заново. */
  ctl.dropId = ctl.dropId || ('u' + Date.now() + '-' + Math.random().toString(16).slice(2, 8));
  const rec = {
    id: ctl.dropId, name: name, dir: upTo, path: path, size: size,
    uploadid: uploadid, uploadsign: upSign, blockList: blockList,
    done: parts.map((p, i) => (p.done ? i : -1)).filter((i) => i >= 0)
  };
  upSaveMeta(rec);
  const saveDone = () => {
    rec.done = parts.map((p, i) => (p.done ? i : -1)).filter((i) => i >= 0);
    upSaveMeta(rec);
  };

  let lastSig = '';
  const report = () => {
    let got = 0, doneN = 0;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].done) { got += parts[i].len; doneN++; } else got += (parts[i].got || 0);
    }
    if (onProgress) onProgress(8 + Math.round((got / size) * 90));
    let busyN = 0;
    for (let i = 0; i < parts.length; i++) if (parts[i].busy) busyN++;
    const sig2 = doneN + '/' + busyN + '/' + parts.length;
    if (sig2 !== lastSig) { lastSig = sig2; stageSay(ctl, 'upload', { done: doneN, busy: busyN, total: parts.length }); }
  };

  /* Одна часть. Служба отвечает отпечатком принятой части — он нам и нужен
     при закреплении файла. */
  const one = async (i) => {
    const p = parts[i];
    p.got = 0;
    const q = enc({
      method: 'upload', type: 'tmpfile', app_id: 250528, path: path,
      uploadid: String(uploadid), uploadsign: String(upSign), partseq: i
    });
    const text = await sendBody('/rest/2.0/pcs/superfile2?' + q, blob.slice(p.at, p.at + p.len), name,
      (f) => { p.got = Math.round(f * p.len); report(); }, ctl);
    let part = {};
    try { part = JSON.parse(text || '{}'); } catch (e) { part = {}; }
    if (part.error_code || (part.errno && part.errno !== 0)) throw upFail(part);
    /* Служба отвечает отпечатком принятой части. Не совпал — часть дошла с
       искажением, и её надо отправить заново (при закреплении служба сверяет
       отпечатки, и с чужой частью файл бы не собрался). */
    const got = String(part.md5 || '').toLowerCase();
    if (got && got !== String(p.md5).toLowerCase()) {
      throw new Error('Часть файла дошла с искажением — отправляю её заново');
    }
    p.done = true; p.got = p.len;
    saveDone();
    report();
  };

  /* Части идут разом, но не все сразу: несколько передач держат связь ровно и
     заметно быстрее одной. Незаконченные части при «Паузе» остаются в списке —
     «Продолжить» дошлёт только их. */
  const worker = async () => {
    for (;;) {
      if (ctl.cancelled) return;
      if (ctl.paused) return;
      let i = -1;
      for (let k = 0; k < parts.length; k++) {
        if (!parts[k].done && !parts[k].busy) { i = k; break; }
      }
      if (i < 0) return;
      const p = parts[i];
      p.busy = true;
      stageSay(ctl, 'upload', { done: parts.filter((x) => x.done).length, busy: parts.filter((x) => x.busy).length, total: parts.length });
      try {
        await one(i);
        p.busy = false;
      } catch (e) {
        p.busy = false; p.got = 0; report();
        if (isStop(e)) { if (ctl.cancelled) throw stopErr(); return; }
        if (e && e.needVerify) throw e;
        p.tries += 1;
        if (p.tries >= 3) throw (e && e.message ? e : new Error('Файл не дошёл — попробуйте ещё раз'));
        await new Promise((r) => setTimeout(r, 600 * p.tries));
      }
    }
  };

  for (;;) {
    if (ctl.cancelled) throw stopErr();
    while (ctl.paused) { await hold(ctl); if (ctl.cancelled) throw stopErr(); }
    let left = false;
    for (let k = 0; k < parts.length; k++) if (!parts[k].done) left = true;
    if (!left) break;
    const before = parts.filter((p) => p.done).length;
    await Promise.all(Array.from({ length: Math.min(UP_AT_ONCE, parts.length) }, () => worker()));
    if (ctl.cancelled) throw stopErr();
    if (ctl.paused) continue;
    if (parts.filter((p) => p.done).length === before) {
      throw new Error('Файл не дошёл — связь с облаком не удержалась. Попробуйте ещё раз');
    }
  }

  /* Все части на месте — закрепляем файл в облаке. Список отпечатков должен
     быть тем же самым, что и при подготовке места. */
  stageSay(ctl, 'finish');
  const finish = await postApi('/api/create?' + enc(Object.assign({}, sig, { isdir: 0, rtype: 1 })), {
    path: path, size: size, uploadid: uploadid, target_path: dir,
    block_list: JSON.stringify(blockList)
  });
  if (finish && finish.errno) throw upFail(finish);
  ctl.dropId = null;
  upDrop(rec.id);
  if (onProgress) onProgress(100);
  return {
    fs_id: String((finish && (finish.fs_id || finish.file_id)) || ''),
    server_filename: name, size: size, md5: (finish && finish.md5) || ''
  };
}

/* ---------- действия над объектами в облаке ----------
   Папку создаём тем же вызовом, которым сайт закрепляет файл, только с
   пометкой «это папка». Переименование, копирование и перемещение идут одной
   дорожкой «управление файлами». Служба ждёт полные пути от корня. */
function joinCloud(dir, name) {
  const d = String(dir || '/').replace(/\/+$/g, '');
  return d + '/' + String(name == null ? '' : name).replace(/^\/+/, '');
}

/* Имя объекта без служебных знаков — их облако не принимает. */
function cloudName(name) {
  return String(name == null ? '' : name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
}

/* Создать папку внутри указанной папки. */
export async function mkdir(dir, name) {
  const n = cloudName(name);
  if (!n) throw new Error('Название папки пустое');
  const sig = await keyParams();
  const path = joinCloud(dir, n);
  const out = await postApi('/api/create?' + enc(sig), {
    path: path, isdir: 1, size: 0, block_list: '[]', rtype: 1
  });
  if (out && out.errno) throw upFail(out);
  return { path: path, name: n };
}

/* Переименование, копирование, перемещение — один и тот же вызов управления
   файлами. opera: 'rename' | 'copy' | 'move'; записи вида { path, newname,
   dest }. Ответ у каждой записи свой, поэтому смотрим ещё и на них. */
async function fileManager(opera, list) {
  const sig = await keyParams();
  const out = await postApi('/api/filemanager?' + enc(Object.assign({}, sig, {
    opera: opera, async: '0', onnest: 1
  })), { filelist: JSON.stringify(list || []) });
  if (out && out.errno) throw upFail(out);
  const info = (out && out.info) || [];
  const bad = info.filter((x) => x && x.errno)[0];
  if (bad) throw upFail(bad);
  return out;
}
export function renamePath(path, newname) { return fileManager('rename', [{ path: path, newname: newname }]); }
export function copyPaths(list) { return fileManager('copy', list); }
export function movePaths(list) { return fileManager('move', list); }

/* ---------- удаление объектов ----------
   Объекты не пропадают сразу: облако увозит их в корзину, откуда их ещё
   можно вернуть. Список для удаления — это перечень путей (не отпечатков),
   как это делает сам сайт. Работа идёт задачей: сперва облако её заводит
   и отвечает номером, потом мы спрашиваем, когда она закончилась. */
function delFail(o) {
  const msg = (o && (o.errmsg || o.error_msg || o.message || o.show_msg)) || '';
  const code = o && (o.errno || o.error_code);
  const need = /need[ _]?verify/i.test(msg) || String(code) === '450016';
  const e = new Error(need
    ? 'Облако просит подтвердить, что это вы: проверка безопасности не пропустила удаление. Подождите пару минут и повторите.'
    : (msg || ('Удалить не вышло (код ' + (code || '?') + ')')));
  e.errno = code; e.needVerify = need;
  return e;
}

/* Удаление: отмеченные пути уходят в корзину. Первый заход — как это делает
   сам сайт: служба берёт список и заводит отдельную работу, номер которой мы
   потом спрашиваем. Если спросить не получается (например, такой адрес есть не
   везде, где открыт клиент), идёт второй заход: служба удаляет сразу по списку,
   одним запросом. Отказ показываем понятным текстом с кодом ответа. */
export async function deletePaths(paths) {
  const list = (paths || []).map((p) => String(p == null ? '' : p)).filter(Boolean);
  if (!list.length) return 0;
  const sig = await keyParams();
  let plain = null;    /* понятная причина отказа, если он был */
  let asked = true;    /* удалось ли спросить о ходе работы */

  let r = null;
  try {
    r = await fileManagerRaw(Object.assign({}, sig, { opera: 'delete', async: '2', onnest: 'fail' }), list);
  } catch (e) { plain = e; }
  if (r && !r.out) plain = hardFail(r.status);
  else if (r && r.out.errno) plain = delFail(r.out);
  else if (r) {
    const info = r.out.info || [];
    const bad = info.filter((x) => x && x.errno)[0];
    const taskid = r.out.taskid || r.out.task_id;
    if (bad && !taskid) plain = delFail(bad);
    else if (!taskid) return list.length;
    else {
      const st = await waitTask(String(taskid), list, sig);
      if (st === 'success') return list.length;
      if (st === 'waited') return list.length;   /* приняли, о конце не сообщили */
      if (st === 'fail') plain = new Error('Облако сообщило, что удаление не прошло. Попробуйте ещё раз.');
      else asked = false;   /* спросить не вышло — идём вторым заходом */
    }
  }
  if (asked) throw plain || new Error('Удалить не вышло — попробуйте ещё раз.');

  /* Второй заход: без отдельной работы, сразу по списку. */
  try {
    const r2 = await fileManagerRaw(Object.assign({}, sig, { opera: 'delete', async: '0', onnest: '1' }), list);
    if (!r2.out) throw hardFail(r2.status);
    if (r2.out.errno) throw delFail(r2.out);
    const bad2 = (r2.out.info || []).filter((x) => x && x.errno)[0];
    if (bad2) throw delFail(bad2);
    return list.length;
  } catch (e) {
    throw plain || (e && e.message ? e : new Error('Удалить не вышло — попробуйте ещё раз.'));
  }
}

/* Спрашиваем о заведённой работе: 'success' — закончилась удачно, 'fail' —
   не прошла, 'waited' — приняли, о конце не сообщили, 'unread' — спросить
   не получилось (например, такого адреса нет в раздаче). */
async function waitTask(taskid, list, sig) {
  let st = '';
  for (let i = 0; i < 15; i += 1) {
    if (i) await new Promise((res) => setTimeout(res, 2000));
    const q = await rawPost('/share/taskquery?' + enc(Object.assign({}, sig, { taskid: String(taskid) })), {
      fileList: JSON.stringify(list)
    });
    if (!q.ok) return 'unread';
    if (q.out && q.out.errno) return 'fail';
    st = String((q.out && q.out.status) || '');
    if (st === 'success') return 'success';
    if (st === 'fail' || st === 'failed') return 'fail';
  }
  return 'waited';
}

/* Запрос к службе с чтением сырого ответа: нужен там, где важно понять код
   ответа и не потерять причину (например, при удалении). */
async function rawPost(path, fields) {
  const body = new URLSearchParams();
  Object.keys(fields || {}).forEach((k) => {
    const v = fields[k];
    if (v !== undefined && v !== null) body.append(k, String(v));
  });
  try {
    const res = await fetch(path, {
      method: 'POST', credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest'
      },
      body
    });
    const text = await res.text();
    let out = null;
    try { out = JSON.parse(text); } catch (e) { out = null; }
    return { ok: !!out, status: res.status, out: out, text: text };
  } catch (e) {
    return { ok: false, status: 0, out: null, text: '' };
  }
}
function fileManagerRaw(query, list) {
  return rawPost('/api/filemanager?' + enc(query), { filelist: JSON.stringify(list) });
}

/* Служба ответила неразборчиво или с ошибкой сервера: вместо общей фразы даём
   понятное русское сообщение с кодом ответа. */
function hardFail(status) {
  const e = new Error(status === 0
    ? 'Связь с облаком оборвалась — попробуйте удалить ещё раз.'
    : (status >= 500
      ? 'Облако сейчас не принимает удаление (ответ ' + status + '). Часто так отвечает защита от частых действий: подождите пару минут и повторите.'
      : 'Служба облака ответила неожиданно (ответ ' + status + '). Попробуйте удалить ещё раз.'));
  e.status = status;
  return e;
}

/* ---------- ИИ-агент ---------- */

/* Общие параметры списка бесед — те же, что использует сам сайт.
   Размер порции — 100: служба отдаёт за раз до ста записей, а всё, что
   больше (проверено на 200 и выше), она молча срезает до тридцати — то есть
   чем больше просишь, тем меньше получаешь. Раньше здесь стояло 20, поэтому
   в панели всегда было видно только 20 самых свежих бесед. */
const REC_Q = {
  app_id: 250528, web: 1, channel: 'dubox', clienttype: 0, lang: 'ru',
  client: 'web', pass_version: '2.8', clientfrom: 'h5', page_size: 100, cursor: ''
};

/* Прошлые беседы из аккаунта. Служба отдаёт их страницами: вместе с
   записями приходит метка следующей страницы (next_cursor) и признак,
   что за ней есть ещё (has_more). Раньше мы брали одну первую страницу,
   поэтому в панели всегда стояли только 20 самых свежих бесед.
   Теперь метка возвращается вызывающему: по ней читается следующая страница. */
export async function recordList(cursor) {
  if (demoToggle) return { list: [], nextCursor: '', hasMore: false };
  const q = cursor ? Object.assign({}, REC_Q, { cursor: String(cursor) }) : REC_Q;
  const data = await call('/ai/proxy/record/list', q);
  if (data && data.errno && data.errno !== 0) { const e = new Error(aiFriendly(data)); e.errno = data.errno; throw e; }
  const box = (data && data.data) || {};
  const arr = box.record_list || [];
  const list = arr
    .map((x) => x.record || x)
    .filter((r) => r && (r.feature_type === undefined || r.feature_type === 15))
    .map((r) => ({
      chatId: String(r.record_id || ''),
      title: String(r.title || 'Беседа'),
      at: (r.time || 0) * 1000
    }))
    .filter((r) => r.chatId);
  const next = box.next_cursor ? String(box.next_cursor) : '';
  return {
    list: list,
    nextCursor: next,
    /* Метка без записей — признак конца списка: просить следующую страницу
       уже бессмысленно. */
    hasMore: !!box.has_more && !!next && list.length > 0
  };
}

/* Переписка одной беседы. Сайт отдаёт её страницами по 20 сообщений,
   старые подгружаются при прокрутке вверх — повторяем это один в один. */
export const MSG_PAGE = 20;

export async function messageList(chatId, pageNo, createTime, pageSize) {
  if (demoToggle) return { name: '', list: [], hasMore: false };
  const size = pageSize || MSG_PAGE;
  /* Курсор переписки служба читает В СЕКУНДАХ. Мы же передавали миллисекунды:
     служба принимала их за далёкое будущее и снова отдавала последнюю
     страницу — из-за этого старые сообщения при прокрутке вверх не
     подгружались. Здесь приводим значение к секундам, в каком бы виде оно
     ни пришло. */
  const rawCur = Number(createTime || 0);
  const cursor = rawCur > 1e11 ? Math.floor(rawCur / 1000) : rawCur;
  const got = await call('/ai/proxy/agent/messagelist', {
    app_id: 250528, web: 1, channel: 'dubox', clienttype: 0, lang: 'ru',
    client: 'web', pass_version: '2.8', clientfrom: 'h5',
    client_source: 1, language: 'ru',
    chat_id: chatId,
    page_no: pageNo || 1,
    page_size: size,
    create_time: cursor || Math.floor(Date.now() / 1000)
  }, { head: true });
  const data = got && got.data;
  /* Откуда взялись сами строки беседы (нужно для моих сообщений, у ответов
     источник виден отдельно — по их файлу):
       'device' — строки служила копия самого браузера;
       'host'   — наш сервер отдал свою готовую копию беседы;
       'remote' — копии не было, строки пришли из удалённого аккаунта.
     Устройство своих строк беседы не держит: со обновлением страницы их
     всё равно читает заново служба. */
  const where = String((got && got.cacheStatus) || '').toUpperCase();
  const qsrc = (got && got.fromDevice) ? 'device'
    : ((where === 'HIT' || where === 'STALE' || where === 'UPDATING' || where === 'EXPIRED') ? 'host' : 'remote');
  /* Сколько шло это чтение — та же отметка, что у файлов ответов.
     По ней в панели видно: строки читались у удалённого аккаунта или взяты
     из готовой копии (тогда чтение мгновенное). */
  const qread = { мс: Number((got && got.мс) || 0), кб: Math.round(Number((got && got.байт) || 0) / 1024) };
  if (data && data.errno && data.errno !== 0) { const e = new Error(aiFriendly(data)); e.errno = data.errno; throw e; }
  const box = (data && data.data) || {};
  const raw = box.message_list || [];
  return {
    name: (box.chat && box.chat.name) || '',
    list: raw.map((m) => { const h = toHistoryMsg(m); h.qsrc = qsrc; h.qread = qread; return h; }),
    /* Служба сама говорит, есть ли дальше страницы: по этому признаку
       видно и конец беседы, когда страница пришла неполной. */
    hasMore: (box.has_more === undefined || box.has_more === null) ? raw.length >= size : !!box.has_more
  };
}

function toHistoryMsg(m) {
  let extra = {};
  try { extra = JSON.parse(m.data || '{}'); } catch (e) { extra = {}; }
  /* Когда сообщение появилось. Нужно, чтобы отличить ответ, который правда
     ещё пишется, от пустого места, которое служба так и не заполнила. */
  const ct = Number(m.ctime || m.create_time || m.createTime || 0);
  return {
    role: m.role === 'user' ? 'user' : 'ai',
    text: String(m.content || ''),
    created: ct > 1e12 ? ct : ct * 1000,
    kind: m.type,
    messageId: m.message_id || '',
    queryId: m.query_id || '',
    /* Сайт по этим отметкам понимает, что ответ содержит готовый файл. */
    docModify: !!(m.is_doc_modify || extra.is_doc_modify),
    meituModify: !!(m.is_meitu_modify || extra.is_meitu_modify),
    /* Отметка службы «ответ закончен»: есть время — ответ готов, нет — над
       ним ещё работают (или он так и не начался). */
    answerTime: Number(m.answer_time || 0),
    /* Служба помечает отменённый ответ числом 2 (у обычного обмена там 1,
       и это ровно то же значение у вопроса, который никто не отменял).
       Остановленную со стороны генерацию (в том числе чужим клиентом)
       видно по этой отметке: над ответом никто не работает, ждать
       и оживлять нечего. */
    canceled: Number(m.is_canceled) === 2,
    scene: m.message_scene !== undefined ? m.message_scene : extra.message_scene,
    asset: answerAsset(extra),
    /* Ответ ещё не выложен: ни текста, ни файла ответа. Показываем это как
       «готовится» и заглядываем за ним ещё раз — иначе на месте ответа
       остаётся пустой пузырь. Но только если ответ не отменён: отменённый
       так и останется пустым, и ждать его бессмысленно. */
    wait: m.role !== 'user'
      && Number(m.is_canceled) !== 2
      && !String(m.content || '').trim()
      && !String((m.data === undefined || m.data === null) ? '' : m.data).trim(),
    attachments: attachmentList(extra, m)
  };
}

/* Сведения об одном файле: часть полей лежит прямо в сообщении, часть — внутри «file». */
function oneAttachment(a) {
  if (!a || typeof a !== 'object') return null;
  if (a.is_ai_prompt_file) return null;
  const file = (a.file && typeof a.file === 'object') ? a.file : {};
  const docId = String(a.doc_id || a.raw_docid || file.doc_id || '');
  const url = String(a.url || a.pic_urls || file.url || '');
  if (!docId && !url) return null;
  return {
    doc_id: docId,
    raw_id: String(a.raw_docid || ''),
    title: String(a.title || a.doc_name || file.title || 'Файл'),
    content_type: String(a.content_type || a.doc_type || file.content_type || ''),
    ext: String(a.ext || a.file_type_ext || file.ext || ''),
    /* Имя файла и признак «служебная выгрузка» держим рядом с грубым видом.
       Список беседы вид подписывает неточно (текстовый .md назван «docx»), и
       без признака служебные выгрузки попадали в общий перечень вложений,
       пока не было прочитано описание самого ответа. */
    filename: String(a.file_name || a.filename || a.doc_name || a.title || file.title || ''),
    file_type: String(a.file_type || file.file_type || ''),
    file_type_ext: String(a.file_type_ext || file.file_type_ext || ''),
    intermediate: !!(a.is_intermediate || a.isIntermediate),
    size: a.size || a.doc_size || file.size || 0,
    duration: a.duration || 0,
    source: a.source || file.source || 0,
    mine: !!(a.is_me || a.is_mine || a.is_user || false),
    url: url
  };
}

/* Ваши файлы и файлы ответа — в одном списке, без повторов.
   Ваши файлы приходят прямо в сообщении, файлы ответа — рядом с текстом; берём оба места. */
function attachmentList(extra, m) {
  const box = [];
  const add = (arr) => {
    if (!Array.isArray(arr)) return;
    arr.forEach((a) => { const o = oneAttachment(a); if (o) box.push(o); });
  };
  add(m && m.attachments);
  add(extra && extra.attachments);
  const seen = {};
  return box.filter((a) => {
    const key = a.doc_id || a.raw_id || a.url || a.title;
    if (!key || seen[key]) return false;
    seen[key] = true;
    return true;
  });
}

/* Сохранённый ответ лежит отдельным файлом на их хранилище — забираем его тем же адресом, что и страница. */
function answerAsset(extra) {
  const raw = (extra && (extra.allURL || extra.all_url)) || '';
  if (!raw) return '';
  return String(raw).replace(/^https?:\/\/[^/]+\//, '/tbfiles/');
}

/* Сохранённый ответ. Он лежит файлом, где каждая строка — кусочек ответа;
   из строк собираем и текст, и вложения (картинки и файлы). */
/* Копия файлов ответов: на устройстве лежат сами файлы, а не разобранные
   ответы. Из строк файла текст и вложения собираются заново при каждом
   открытии беседы и при каждой подгрузке — значит, любые правки разбора
   видно сразу, а сеть для повторного показа уже не нужна.
   Ключ — путь файла без подписи: подпись меняется на каждом заходе, и по ней
   копия никогда бы не нашлась.
   Правило простое: ответ, который ещё пишется, копии не касается вообще —
   читается и разбирается ровно так, как это было до появления копии. В копию
   он попадёт сам, обычным путём, когда его в следующий раз прочтут уже
   закрытым. Отдельных действий «после ответа» для этого не нужно. */
const ANSWER_CACHE = 'oblako-answers-v1';
const ANSWER_CACHE_MAX = 120;      /* сколько файлов держим сверх прочитанного в этом заходе */
const ANSWER_CACHE_KEEP = 600;     /* сколько согласны держать всего — предохранитель */
/* Файлы, прочитанные в этом заходе, из копии не отпускаем. Иначе большая
   беседа в копию не помещается и сама себя вытесняет: при каждой перезагрузке
   её файлы читались бы с сервера заново, хотя лежат на устройстве. Отпускаем
   то, что в этом заходе не читалось. */
const answerKeep = new Set();
/* Ключ записи копии текстом: box.keys() отдаёт запросы, а не строки, и
   сравнивать их с сохранёнными путями напрямую нельзя. */
function keyText(x) { return typeof x === 'string' ? x : String((x && x.url) || ''); }

function cacheKey(url) {
  try {
    const u = new URL(url, location.origin);
    return location.origin + u.pathname;
  } catch (e) { return url; }
}

async function fromFileCopy(url) {
  try {
    if (typeof caches === 'undefined' || !caches.open) return '';
    const box = await caches.open(ANSWER_CACHE);
    const hit = await box.match(cacheKey(url));
    if (!hit) return '';
    answerKeep.add(cacheKey(url));
    return await hit.text();
  } catch (e) { return ''; }
}

async function toFileCopy(url, raw) {
  try {
    if (typeof caches === 'undefined' || !caches.open) return;
    const box = await caches.open(ANSWER_CACHE);
    const k = cacheKey(url);
    answerKeep.add(k);
    await box.put(k, new Response(raw, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } }));
    /* Копию не держим без предела, но нужное не выбрасываем: сначала отпускаем
       то, что в этом заходе не читалось (самое старое), и только если и этого
       мало — самое старое из прочитанного. */
    let keys = await box.keys();
    const spare = keys.filter((x) => !answerKeep.has(keyText(x)));
    let left = keys.length;
    let i = 0;
    while (left > ANSWER_CACHE_MAX && i < spare.length) {
      if (await box.delete(keyText(spare[i]))) left--;
      i++;
    }
    keys = await box.keys();
    for (i = 0, left = keys.length; left > ANSWER_CACHE_KEEP && i < keys.length; i++) {
      if (await box.delete(keyText(keys[i]))) left--;
    }
  } catch (e) { /* копия — дело необязательное */ }
}

/* ---------- разбор ответа в отдельном потоке ----------
   Разбор файла ответа — работа тяжёлая и целиком зависит только от самого
   файла: ни сети, ни состояния страницы ему не нужно. Поэтому уводим её в
   отдельный поток, а окно в это время остаётся свободным — большая беседа
   больше не подвешивает страницу на время разбора.

   Поток заводим один на заход и держим: заводить его на каждый ответ дороже,
   чем разбирать. Если поток не завёлся или почему-то не ответил — разбираем
   на месте, как раньше: разбор — дело нужное, а не обязательное. */
const PARSE_WAIT = 8000;      /* сколько ждём ответа потока, мс */
/* Разбор идёт сразу в нескольких отдельных потоках: файлов в порции бывает до
   пяти, и одному потоку пришлось бы разбирать их по очереди, а окно ждало бы
   последнего. Потолок жёсткий — четыре, и завод потока на каждый файл запрещён:
   замеры это подтвердили. На 24 файлах (70 МБ): 785 мс на одном потоке, 416 на
   двух, 248 на четырёх, 227 на двенадцати и 273 на двадцати четырёх — то есть
   поток на каждое сообщение медленнее, чем четыре. На одной порции из пяти
   ответов (15 МБ): 172 мс на одном, 104 на двух, 78 на трёх, 69 на четырёх и
   67 на пяти — весь выигрыш берётся уже на четырёх. Больше четырёх не заводим. */
const PARSE_LANES = (() => {
  const c = (typeof navigator !== 'undefined' && navigator.hardwareConcurrency) ? navigator.hardwareConcurrency : 4;
  return Math.max(2, Math.min(4, c - 1));
})();
const lanes = [];             /* каналы разбора: у каждого свой поток, заводим по мере надобности */
const answerWait = new Map(); /* чего ждём: номер запроса → кому отдать ответ */
let answerSeq = 0;

/* Канал перестал отвечать: отпускаем его ожидания — их разберут на месте. */
function laneStop(lane, why) {
  lane.off = true;
  try { if (lane.w) lane.w.terminate(); } catch (e) { /* уже мёртв */ }
  lane.w = null;
  lane.ids.forEach((id) => {
    const rec = answerWait.get(id);
    if (!rec) return;
    answerWait.delete(id);
    clearTimeout(rec.timer);
    rec.no(why || 'поток недоступен');
  });
  lane.ids.clear();
}

function laneMake() {
  const lane = { w: null, off: false, ids: new Set(), n: lanes.length + 1 };
  try {
    lane.w = new Worker(new URL('./answer.worker.js', import.meta.url), { type: 'module' });
  } catch (e) { lane.off = true; lane.w = null; return lane; }
  lane.w.onmessage = (ev) => {
    const d = (ev && ev.data) || {};
    const rec = answerWait.get(d.id);
    lane.ids.delete(d.id);
    if (!rec) return;                 /* ответ опоздал — этот файл уже разобрали на месте */
    answerWait.delete(d.id);
    clearTimeout(rec.timer);
    if (d.ok) rec.ok(d.parsed, d.ms);
    else rec.no(d.error || 'разбор не удался');
  };
  lane.w.onerror = () => laneStop(lane, 'поток не отвечает');
  lane.w.onmessageerror = () => laneStop(lane, 'поток не отвечает');
  return lane;
}

/* Канал для нового файла: самый свободный; если все заняты, а каналов ещё
   меньше предела — заводим ещё один. Ни одного живого канала не осталось —
   разбираем на месте. */
function lanePick() {
  let best = null;
  for (const l of lanes) {
    if (l.off) continue;
    if (!best || l.ids.size < best.ids.size) best = l;
  }
  if (best && (best.ids.size === 0 || lanes.length >= PARSE_LANES)) return best;
  if (lanes.length < PARSE_LANES) {
    const l = laneMake();
    lanes.push(l);
    if (!l.off) return l;
  }
  return best;
}

/* Разбор в стороне. Возвращаем и то, где он прошёл: номер канала показывает
   панель «Источники», чтобы не было сомнений. */
async function parseOffThread(raw) {
  const lane = lanePick();
  if (!lane || !lane.w) {
    const t = performance.now();
    return { parsed: parseAnswer(raw), ms: performance.now() - t, lane: 0, lanes: lanes.length };
  }
  const id = ++answerSeq;
  lane.ids.add(id);
  return await new Promise((ok, no) => {
    const timer = setTimeout(() => {
      answerWait.delete(id);
      lane.ids.delete(id);
      no(new Error('нет ответа'));
    }, PARSE_WAIT);
    answerWait.set(id, {
      ok: (parsed, ms) => ok({ parsed: parsed, ms: ms, lane: lane.n, lanes: lanes.length }),
      no: (why) => no(new Error(String(why || 'нет ответа'))),
      timer: timer
    });
    try { lane.w.postMessage({ id: id, raw: raw }); }
    catch (e) {
      clearTimeout(timer);
      answerWait.delete(id);
      lane.ids.delete(id);
      no(e);
    }
  });
}

/* Тихо кладём файл ответа в копию на устройстве, не разбирая его. Нужно
   для доготовки следующей порции: пока человек читает текущую, файлы
   следующей уже ложатся на диск — и следующий шаг открывается сразу, а
   разбор идёт потом, когда ответ и впрямь показывается. */
export async function warmAnswerCopy(asset) {
  if (!asset) return false;
  try {
    const had = await fromFileCopy(asset);
    if (had) return true;
  } catch (e) { /* копии нет — сейчас положим */ }
  try {
    const res = await fetch(asset, { credentials: 'same-origin' });
    if (!res.ok) return false;
    const raw = await res.text();
    if (!raw) return false;
    toFileCopy(asset, raw).catch(() => {});
    return true;
  } catch (e) { return false; }
}

export async function answerParts(asset, fresh) {
  if (!asset) return { text: '', groups: [], payloads: [] };
  const url = asset;
  const t0 = performance.now();
  let raw = '';
  let fromCopy = false;
  /* Откуда взят файл: 'device' — с устройства, 'host' — из общей копии на нашем
     сервере, 'storage' — из хранилища, 'live' — идущий ответ в обход копий,
     'net' — обычный запрос без пометок. */
  let src = '';
  /* Копия — только для закрытого ответа. У идущего её не читаем и не пишем,
     чем бы это ни грозило: его видно ровно так же, как до появления копии. */
  const canUseCopy = !fresh;
  if (canUseCopy) {
    raw = await fromFileCopy(url);
    fromCopy = !!raw;
    if (fromCopy) src = 'device';
  }
  if (!raw) {
    const res = await fetch(url, fresh
      /* Ответ, который ещё дописывается, спрашиваем заново и помечаем отдельной
         отметкой: по ней наш сервер не отдаёт его из своей копии. */
      ? { credentials: 'same-origin', cache: 'no-store', headers: { 'X-Fresh': '1' } }
      : { credentials: 'same-origin' });
    if (!res.ok) throw new Error('Ответ не открылся');
    /* Наш сервер сам помечает, откуда он отдал файл: из своей копии или из
       хранилища. Эту же пометку видит и родной клиент. */
    let where = '';
    try { where = String(res.headers.get('X-Cache-Status') || '').toUpperCase(); } catch (e) { where = ''; }
    raw = await res.text();
    if (fresh) src = 'live';
    else if (where === 'HIT' || where === 'STALE' || where === 'UPDATING' || where === 'EXPIRED') src = 'host';
    else if (where === 'MISS') src = 'storage';
    else if (where === 'BYPASS') src = 'live';
    else src = 'net';
    /* Закрытый файл кладём в копию: следующий показ этой беседы соберётся
       из неё, без похода в сеть. Идущий ответ не кладём никогда. */
    if (canUseCopy && raw) toFileCopy(url, raw).catch(() => {});
  }
  const t1 = performance.now();
  /* Разбор делаем каждый раз заново — из строк файла. Сам разбор идёт в
     отдельном потоке: пока он считает, окно свободно. Если поток недоступен
     или не ответил вовремя — разбираем на месте, как раньше; потерять ответ
     из-за этого нельзя. */
  let parsed = null;
  let laneN = 0;
  let laneAll = 0;
  try {
    const pr = await parseOffThread(raw);
    parsed = pr.parsed;
    laneN = pr.lane || 0;
    laneAll = pr.lanes || 0;
  } catch (e) {
    const tm0 = performance.now();
    parsed = parseAnswer(raw);
    laneN = 0;
  }
  if (!parsed) parsed = { text: '', groups: [], payloads: [], done: false };
  const t2 = performance.now();
  /* Короткая справка о файле: её показывает панель разработчика. */
  const stat = { кб: Math.round(raw.length / 1024), чтение: Math.round(t1 - t0), разбор: Math.round(t2 - t1), поток: laneN, потоков: laneAll };
  mark('файл ответа', t2 - t0, { КБ: stat.кб, чтение_мс: stat.чтение, разбор_мс: stat.разбор, в_потоке: laneN, потоков: laneAll, из_копии: fromCopy, свежий: !!fresh, откуда: src });
  return {
    text: String(parsed.text || '').replace(/\n{3,}/g, '\n\n').trim(),
    groups: parsed.groups || [],
    /* События ответа нужны, чтобы восстановить ленту шагов в переписке. */
    payloads: parsed.payloads || [],
    /* Служба отметила конец ответа — файл дописан целиком. */
    done: !!parsed.done,
    /* Откуда взяли файл и сколько это заняло — для панели разработчика. */
    src: src,
    stat: stat
  };
}

/* Отметки времени за сессию: их показывает панель разработчика. Отдаём копию,
   чтобы никто снаружи не мог затереть сам список отметок. */
export function marks() { return tm.slice(); }

/* ---------- копия переписки на устройстве ----------
   Храним последнюю показанную порцию беседы: её хватает, чтобы нарисовать
   беседу сразу после обновления страницы, не дожидаясь сети. Копия — не
   замена службе: показ из неё тут же сверяется с беседой в аккаунте, и её
   слово решает. Файлы ответов берём из своей копии файлов (или из общей
   копии на нашем сервере), поэтому ни адреса, ни подписи в копии переписки
   не нужны. */
const CHAT_CACHE = 'oblako-chats-v2';
const CHAT_CACHE_OLD = 'oblako-chats-v1';
const CHAT_CACHE_MAX = 30;           /* сколько бесед держим на устройстве */
const CHAT_CACHE_TTL = 7 * 24 * 3600 * 1000;
/* Сколько строк беседы лежит в копии. Раньше копия хранила только последнюю
   показанную часть (двадцать строк), и старшие сообщения при каждом открытии
   читались у службы заново. Теперь копия держит куда больше — сколько
   помещается, — а предел задан и числом строк, и объёмом. */
const CHAT_COPY_ROWS = 800;
const CHAT_COPY_BYTES = 3000000;
/* Сколько самых свежих строк копия хранит целиком — примерно один экран.
   У остальных остаётся только основа: кто, что сказал, когда, какие файлы;
   картинки, лента шагов и разбор ответов собираются заново из копии файлов
   ответов — это быстро и идёт вслед за показом. Полные двадцать строк весили
   почти мегабайт — на одной только ленте шагов было больше тридцати килобайт
   на строку, и старших строк в копию помещалось всего два-три десятка. */
export const COPY_FULL_ROWS = 10;

export function slimCopyRow(m) {
  if (!m) return m;
  const out = Object.assign({}, m);
  out.steps = null;
  out.blocks = [];
  out.pageThumbs = [];
  out.enriched = false;
  out.snapText = false;
  delete out.events;
  delete out.payloads;
  out.attachments = (m.attachments || []).map((a) => {
    if (!a) return a;
    const b = Object.assign({}, a);
    delete b.preview;
    delete b.raw;
    delete b.pageThumbs;
    return b;
  });
  return out;
}

/* Обрезаем список строк до предела по числу и по объёму. Считаем объём по
   строкам сразу, одним проходом: прежде каждая примерка пересобирала весь
   оставшийся список целиком, и на большой беседе это занимало заметное время. */
function trimCopyRows(rows, maxRows, maxBytes) {
  let arr = rows || [];
  if (arr.length > maxRows) arr = arr.slice(-maxRows);
  if (!arr.length) return arr;
  let total = 0;
  let cut = arr.length - 1;
  for (let i = arr.length - 1; i >= 0; i--) {
    let one = 0;
    try { one = JSON.stringify(arr[i]).length + 1; } catch (e) { one = 0; }
    if (total + one > maxBytes && i < arr.length - 1) break;
    total += one;
    cut = i;
  }
  return cut > 0 ? arr.slice(cut) : arr;
}

function chatKey(id) {
  return location.origin + '/chat-copy/' + encodeURIComponent(String(id));
}

/* Копию прежнего образца убираем с устройства: она умела держать в себе
   недописанный ответ и после обновления страницы показывала его как готовый.
   Читать её нельзя, поэтому просто отпускаем при первом же обращении. */
let oldDrop = false;
function dropOldChatCopy() {
  if (oldDrop) return;
  oldDrop = true;
  try {
    if (typeof caches !== 'undefined' && caches.delete) caches.delete(CHAT_CACHE_OLD);
  } catch (e) { /* необязательно */ }
}

export async function readChatCopy(chatId) {
  dropOldChatCopy();
  try {
    if (!chatId || typeof caches === 'undefined' || !caches.open) return null;
    const box = await caches.open(CHAT_CACHE);
    const hit = await box.match(chatKey(chatId));
    if (!hit) return null;
    const data = await hit.json();
    if (!data || !data.msgs || !data.msgs.length) return null;
    /* Совсем старую копию не показываем: беседа с тех пор могла сильно
       измениться, и мгновенный показ из неё был бы уже не в помощь. */
    if (data.savedAt && (Date.now() - data.savedAt) > CHAT_CACHE_TTL) {
      await box.delete(chatKey(chatId));
      return null;
    }
    return data;
  } catch (e) { return null; }
}

/* Сколько бесед лежит в копии на устройстве — это показывает панель
   «Источники», чтобы копия не была для вас невидимой. */
export async function chatCopyCount() {
  dropOldChatCopy();
  try {
    if (typeof caches === 'undefined' || !caches.open) return -1;
    const box = await caches.open(CHAT_CACHE);
    return (await box.keys()).length;
  } catch (e) { return -1; }
}

/* Разовая уборка: стираем копии бесед, накопленные прежними сборками.
   Строки беседы устройство больше не держит — им там не место; беседа
   и её ответы всегда читаются у службы, а содержимое — из кэша ответов. */
export async function wipeChatCopies() {
  try { if (typeof caches !== 'undefined' && caches.delete) await caches.delete(CHAT_CACHE); } catch (e) { /* необязательно */ }
}

/* Ответ считается законченным, только когда об этом сказала служба (или его
   отменили). Пока она молчит, сообщение в копию не кладём: после обновления
   страницы его надо показать заново — с начала и вместе с шагами, — а не как
   готовое. */
function finishedCopyMsg(m) {
  if (!m) return false;
  if (m.role !== 'ai') return true;
  return !!(m.canceled || m.over || Number(m.answerTime || 0) > 0
    || m.status === 'done' || m.status === 'gone');
}

export async function writeChatCopy(chatId, data) {
  dropOldChatCopy();
  try {
    if (!chatId || !data || !data.msgs || !data.msgs.length) return;
    if (typeof caches === 'undefined' || !caches.open) return;
    const msgs = data.msgs.map((m) => {
      /* Картинки-вставки к своему файлу берём у службы заново: их адреса со
         временем перестают открываться, а копия должна показываться и через
         день. Текст, шаги и адреса файлов ответов менять не нужно — они и так
         постоянные. */
      const at = (m.attachments || []).map((a) => {
        if (!a || !a.preview) return a;
        const b = Object.assign({}, a);
        delete b.preview;
        return b;
      });
      return Object.assign({}, m, { attachments: at });
    });
    let end = msgs.length;
    while (end > 0 && !finishedCopyMsg(msgs[end - 1])) end--;
    const keepMsgs = msgs.slice(0, end);
    if (!keepMsgs.length) return;
    /* Держим сколько помещается: отпускаем самые давние строки. */
    const rows = trimCopyRows(keepMsgs, CHAT_COPY_ROWS, CHAT_COPY_BYTES)
      .map((m, i, arr) => (i >= arr.length - COPY_FULL_ROWS ? m : slimCopyRow(m)));
    /* cursor и page — та самая точка, с которой служба продолжала отдавать
       старшие порции: отсчёт времени и номер следующей страницы. Без них
       после перезагрузки листание к началу ленты пошло бы либо мимо строк,
       либо по уже показанным. */
    const body = JSON.stringify({
      title: data.title || '', at: Number(data.at || 0), msgs: rows, savedAt: Date.now(),
      cursor: Number(data.cursor || 0), page: Number(data.page || 0) || 1, hasMore: data.hasMore !== false
    });
    const box = await caches.open(CHAT_CACHE);
    await box.put(chatKey(chatId), new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
    /* Копий не должно быть слишком много: отпускаем самые давние записи. */
    const keys = await box.keys();
    if (keys.length > CHAT_CACHE_MAX) {
      const infos = [];
      for (const k of keys) {
        let t = 0;
        try { const r = await box.match(k); const d = r ? await r.json() : null; t = (d && d.savedAt) || 0; } catch (e) { t = 0; }
        infos.push({ k: k, t: t });
      }
      infos.sort((a, b) => a.t - b.t);
      for (let i = 0; i + CHAT_CACHE_MAX < infos.length; i++) await box.delete(infos[i].k);
    }
  } catch (e) { /* копия — дело необязательное */ }
}

/* ---------- короткая копия списка бесед на устройстве ----------
   Самый долгий шаг входа — список бесед: левая панель стоит пустой, пока его
   не принесёт служба. Держим у себя только оглавление этого списка — номер,
   название и время, без самой переписки, — чтобы панель наполнялась сразу,
   как только открылась страница. Это не подмена службы: её список всё равно
   спрашивается следом, а чего в нём нет — из панели уходит. */
const LIST_CACHE = 'oblako-chatlist-v1';
const LIST_CACHE_MAX = 30;            /* сколько бесед держим в оглавлении */
const LIST_CACHE_TTL = 7 * 24 * 3600 * 1000;

function listKey() {
  /* Оглавление бесед тоже своё у каждого аккаунта: иначе панель показывала
     бы названия чужого аккаунта, пока не придёт ответ службы. */
  const a = accPick();
  return location.origin + '/chat-list/copy-' + (a || 'default');
}

/* ---------- свой список бесед, которых служба больше не называет ----------
   Случается, что запись беседы из списка пропала, а сама переписка у службы
   цела: её по-прежнему можно прочитать по номеру и в неё можно писать.
   Тогда беседу заводим мы сами: держим её номер, название и время у себя и
   показываем в панели ровно так же, как обычную — ничем не отличимо. */
/* Память о беседах живёт у нас на машине, а не в браузере: убрали беседу
   здесь — в другом браузере о ней тоже знают. Браузер держит лишь копию —
   для мгновенного показа и работы без сети. При входе копия и запись с
   машины складываются вместе: у каждой беседы по две отметки времени —
   когда её вписали (at) и когда убрали (off); чья отметка свежее, та и верна.
   Поэтому браузеры не спорят между собой, а дополняют друг друга. */
const STORE_KEY = 'oblako-chat-store-v2';
const STORE_KEEP = 4000;

function storeEmpty() { return { gone: {}, back: {}, saved: {}, trash: {} }; }

function storeSan(d) {
  const o = storeEmpty();
  const g = (d && d.gone) || {};
  const b = (d && d.back) || {};
  Object.keys(g).forEach((k) => { const t = Number(g[k] || 0); if (k && t) o.gone[String(k)] = t; });
  Object.keys(b).forEach((k) => { const t = Number(b[k] || 0); if (k && t) o.back[String(k)] = t; });
  ['saved', 'trash'].forEach((sec) => {
    const src = (d && d[sec]) || {};
    Object.keys(src).forEach((k) => {
      if (!k) return;
      const v = src[k] || {};
      o[sec][String(k)] = {
        title: String(v.title || 'Беседа').slice(0, 200),
        at: Number(v.at || 0),
        off: Number(v.off || 0)
      };
    });
  });
  return o;
}

/* Складываем две записи: по каждой беседе и каждому полю берём более
   свежую отметку. */
function storeMerge(a, b) {
  const out = storeEmpty();
  [a, b].forEach((src) => {
    src = src || {};
    ['gone', 'back'].forEach((sec) => {
      Object.keys(src[sec] || {}).forEach((k) => {
        const t = Number((src[sec] || {})[k] || 0);
        if (k && t > Number(out[sec][k] || 0)) out[sec][k] = t;
      });
    });
    ['saved', 'trash'].forEach((sec) => {
      Object.keys(src[sec] || {}).forEach((k) => {
        const v = (src[sec] || {})[k] || {};
        const cur = out[sec][k] || { title: 'Беседа', at: 0, off: 0 };
        const at = Number(v.at || 0);
        const fresh = at >= Number(cur.at || 0);
        out[sec][k] = {
          title: String((fresh ? (v.title || cur.title) : cur.title) || 'Беседа').slice(0, 200),
          at: Math.max(at, Number(cur.at || 0)),
          off: Math.max(Number(v.off || 0), Number(cur.off || 0))
        };
      });
    });
  });
  return storeTrim(out);
}

/* Запись не должна расти бесконечно: держим самые свежие беседы, а старые
   памятки об удалении забываем — они уже ни к чему. */
function storeTrim(st) {
  const now = Date.now();
  const half = 180 * 24 * 3600 * 1000;
  ['gone', 'back'].forEach((sec) => {
    const d = st[sec] || {};
    Object.keys(d).forEach((k) => { if (now - Number(d[k] || 0) > half) delete d[k]; });
    const ids = Object.keys(d);
    if (ids.length > 2000) {
      ids.sort((x, y) => Number(d[y] || 0) - Number(d[x] || 0)).slice(2000).forEach((k) => { delete d[k]; });
    }
  });
  ['saved', 'trash'].forEach((sec) => {
    const d = st[sec] || {};
    const ids = Object.keys(d);
    if (ids.length > STORE_KEEP) {
      ids.sort((x, y) => Number((d[y] || {}).at || 0) - Number((d[x] || {}).at || 0))
        .slice(STORE_KEEP).forEach((k) => { delete d[k]; });
    }
  });
  return st;
}

/* Переносим то, что уже накопили прежние сборки в этом браузере: корзину,
   памятки об удалении и свой список бесед. Делается один раз. */
function storeFromOld() {
  const st = storeEmpty();
  try {
    const rawG = localStorage.getItem('oblako-chat-gone-v1');
    const g = rawG ? JSON.parse(rawG) : null;
    Object.keys(g || {}).forEach((k) => { if (k) st.gone[k] = Number(g[k] || Date.now()); });
  } catch (e) { /* старое — дело необязательное */ }
  ['oblako-chat-saved-v1', 'oblako-chat-trash-v1'].forEach((key, i) => {
    const sec = i ? 'trash' : 'saved';
    try {
      const raw = localStorage.getItem(key);
      const list = raw ? JSON.parse(raw) : null;
      (Array.isArray(list) ? list : []).forEach((r) => {
        if (r && r.chatId) {
          st[sec][String(r.chatId)] = { title: String(r.title || 'Беседа').slice(0, 200),
                                        at: Number(r.at || Date.now()), off: 0 };
        }
      });
    } catch (e) { /* необязательно */ }
  });
  return st;
}

function storeLoad() {
  try {
    const raw = localStorage.getItem(storeKeyNow());
    if (raw) return storeSan(JSON.parse(raw));
  } catch (e) { /* копия — дело необязательное */ }
  /* Старые записи без разметки аккаунта переносим только туда, где аккаунт
     не выбран вовсе: иначе беседы одного аккаунта въезжали бы в другой. */
  const st = accPick() ? storeEmpty() : storeFromOld();
  storeSave(st);
  return st;
}

function storeSave(st) {
  try { localStorage.setItem(storeKeyNow(), JSON.stringify(st)); } catch (e) { /* необязательно */ }
}

/* Запись о беседах — у каждого аккаунта своя. Иначе беседа, заведённая или
   возвращённая в одном аккаунте, показывалась и в другом: копия в браузере
   была одна на всех. Запись с машины тоже своя у каждого (см. accPick). */
function storeKeyNow() {
  const a = accPick();
  return STORE_KEY + (a ? '-' + a : '-default');
}

/* Какой аккаунт выбран в этом браузере. Номер передаём в адресе явно: на
   веб-сервере печеньки хранилища подменяются своими и до службы номер
   аккаунта из них не доходит. Если выбор не сделан — не передаём ничего,
   и служба берёт аккаунт по умолчанию. */
function accPick() {
  try {
    const m = document.cookie.match(/(?:^|;\s*)tb_acc=([^;]*)/);
    return m ? decodeURIComponent(m[1]).trim() : '';
  } catch (e) { return ''; }
}

/* Номер выбранного аккаунта — та самая пометка, по которой служба различает
   владельцев файлов и бесед. */
export function accountMark() { return accPick(); }

function chatsUrl() {
  const a = accPick();
  return '/tbview/chats' + (a ? '?acc=' + encodeURIComponent(a) : '');
}

/* Рассказываем машине про изменения, а в ответ принимаем то, что накопили
   другие браузеры. Сети нет — запись останется у нас и уйдёт при следующем входе. */
function storePush(st) {
  try {
    fetch(chatsUrl(), {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ acc: accPick(), store: st })
    }).then((r) => (r && r.ok ? r.json() : null)).then((d) => {
      if (d && d.ok && d.store) storeSave(storeMerge(storeLoad(), storeSan(d.store)));
    }).catch(() => { /* ничего */ });
  } catch (e) { /* ничего */ }
}

/* Читаем запись с машины и складываем её со своей копией. */
export async function storePull() {
  const mine = storeLoad();
  let far = null;
  try {
    const r = await fetch(chatsUrl(), { credentials: 'same-origin', cache: 'no-store' });
    const d = r && r.ok ? await r.json() : null;
    if (d && d.ok && d.store) far = storeSan(d.store);
  } catch (e) { /* машина недоступна — работаем на своей копии */ }
  if (!far) return mine;
  const all = storeMerge(mine, far);
  storeSave(all);
  if (JSON.stringify(all) !== JSON.stringify(far)) storePush(all);
  return all;
}

/* Беседа, записанную которую мы держим сами: её нет в списке службы, но
   переписка по номеру цела — показываем её наравне с прочими. */
export function savedChats() {
  const all = storeLoad();
  const st = all.saved;
  const back = all.back || {};
  return Object.keys(st)
    /* Возвращённую человеком беседу показываем всегда: служебная памятка
       «спрятать» не должна перебивать его решение — иначе возвращённая
       беседа пропадала из панели без следа. */
    .filter((k) => Number(st[k].at || 0) > Number(st[k].off || 0)
                || Number(back[k] || 0) > Number(st[k].off || 0))
    .map((k) => ({ chatId: k, title: st[k].title, at: Number(st[k].at || 0) }))
    .sort((a, b) => b.at - a.at);
}

/* Беседа, которую человек сам вернул из корзины. Только она и помечается
   в панели как восстановленная: беседа, пропавшая из списка службы, но живая
   по номеру, — обычная, её просто завели заново. */
export function wasRestored(chatId) {
  const k = String(chatId || '');
  if (!k) return false;
  const st = storeLoad();
  return !!(st.trash && st.trash[k]);
}

export function saveChatRecord(chatId, title, at) {
  const k = String(chatId || '');
  if (!k) return;
  const st = storeLoad();
  const prev = st.saved[k] || { at: 0, off: 0 };
  const off = Number(prev.off || 0);
  st.saved[k] = { title: String(title || prev.title || 'Беседа').slice(0, 200),
                  at: Math.max(Number(at || Date.now()), off + 1), off: off };
  storeSave(st); storePush(st);
}

export function dropSavedChat(chatId) {
  const k = String(chatId || '');
  if (!k) return;
  const st = storeLoad();
  const prev = st.saved[k];
  if (!prev) return;
  prev.off = Date.now();
  /* Спрятанную самой страницей беседу кладём в корзину: без этого её нельзя
     было вернуть — она исчезала навсегда и без следа. */
  const tb = st.trash[k] || { at: 0, off: 0 };
  st.trash[k] = { title: String(prev.title || tb.title || 'Беседа').slice(0, 200),
                  at: Math.max(Date.now(), Number(tb.off || 0) + 1), off: Number(tb.off || 0) };
  storeSave(st); storePush(st);
}

/* Что о беседе знает служба, если спросить её по номеру. Нужно, чтобы
   завести пропавшую запись: название берём её же, а по числу строк видим,
   есть ли в беседе переписка (пустой номер в список не тащим). */
export async function savedChatInfo(chatId) {
  try {
    const got = await call('/ai/proxy/agent/messagelist', {
      app_id: 250528, web: 1, channel: 'dubox', clienttype: 0, lang: 'ru',
      client: 'web', pass_version: '2.8', clientfrom: 'h5',
      client_source: 1, language: 'ru',
      chat_id: String(chatId || ''),
      page_no: 1, page_size: 20,
      create_time: Math.floor(Date.now() / 1000)
    }, { head: true });
    /* Ответ службы приходит в обёртке {data, …}, а иногда — с ешё одной
       ступенью внутри, и поле «код» при этом не всегда есть. Поэтому
       «служба отвечает» определяем по самому делу: есть ли у беседы
       название или строки. — раньше здесь смотрели только на поле кода,
       и при его отсутствии ответа как бы не было. */
    const body = (got && got.data) || {};
    const inner = (body && body.data) || {};
    const d = (inner && (inner.chat || inner.message_list)) ? inner : body;
    const rows = d.message_list ? d.message_list.length : 0;
    const name = String((d.chat && d.chat.name) || '');
    const has = !!(name || rows);
    return { name: name, rows: rows, reachable: has, ok: has };
  } catch (e) { return { name: '', rows: 0, reachable: false, ok: false }; }
}

/* ---------- память об удалённых беседах ----------
   Беседа уходит из аккаунта сразу, но её оглавление ещё лежит у нас на
   устройстве: панель наполнялась из копии до ответа службы, и удалённая
   беседа возвращалась на экран при каждом обновлении страницы. Держим
   короткий список тех, кого мы сами убрали, и не пускаем их ни из копии,
   ни из ответа службы — пока она не перестанет называть их вовсе. */
function goneLoad() {
  const st = storeLoad();
  const out = {};
  const g = st.gone || {};
  const b = st.back || {};
  Object.keys(g).forEach((k) => {
    if (Number(g[k] || 0) > Number(b[k] || 0)) out[k] = Number(g[k] || 0);
  });
  return out;
}

function goneHas(id) {
  const k = String(id || '');
  return !!(k && goneLoad()[k]);
}

function goneDrop(list) {
  const d = goneLoad();
  return (list || []).filter((r) => !(r && d[String(r.chatId || r.chat_id || '')]));
}

/* Беседу убрали: запоминаем это и в ту же минуту чистим нашу копию
   оглавления — иначе она вернёт её на экран при следующем открытии. */
export function forgetChat(id) {
  const k = String(id || '');
  if (!k) return;
  const st = storeLoad();
  st.gone[k] = Date.now();
  storeSave(st); storePush(st);
}

/* Тот же список — но без бесед, которые мы уже убрали: им не место ни
   в панели, ни в копии, даже если служба пришлёт их следом. */
export function withoutDeletedChats(list) {
  return goneDrop(list);
}

/* Отменяем памятку об удалении — беседа снова показывается в списке. */
export function unforgetChat(id) {
  const k = String(id || '');
  if (!k) return;
  const st = storeLoad();
  st.back[k] = Date.now();
  storeSave(st); storePush(st);
}

/* ---------- корзина удалённых бесед ----------
   Беседу убрали из панели — её номер и название кладём в корзину. Живёт она
   у нас на машине и без срока: пока беседу не вернут, запись цела, и в любом
   браузере корзина одна и та же. Вернуть беседу — значит снять памятку об
   удалении и снова показать её в списке, уже помеченной как восстановленную. */

export function trashChats() {
  const st = storeLoad().trash;
  return Object.keys(st)
    .filter((k) => Number(st[k].at || 0) > Number(st[k].off || 0))
    .map((k) => ({ chatId: k, title: st[k].title, at: Number(st[k].at || 0) }))
    .sort((a, b) => b.at - a.at);
}

export function addToTrash(chatId, title) {
  const k = String(chatId || '');
  if (!k) return;
  const st = storeLoad();
  const prev = st.trash[k] || { at: 0, off: 0 };
  const off = Number(prev.off || 0);
  st.trash[k] = { title: String(title || prev.title || 'Беседа').slice(0, 200),
                  at: Math.max(Date.now(), off + 1), off: off };
  storeSave(st); storePush(st);
}

export function dropFromTrash(chatId) {
  const k = String(chatId || '');
  if (!k) return;
  const st = storeLoad();
  const prev = st.trash[k];
  if (!prev) return;
  prev.off = Date.now();
  storeSave(st); storePush(st);
}

export function clearTrash() {
  const st = storeLoad();
  const now = Date.now();
  Object.keys(st.trash).forEach((k) => {
    st.trash[k].off = Math.max(Number(st.trash[k].off || 0), now);
  });
  storeSave(st); storePush(st);
}

/* Вернуть беседу из корзины: снимаем памятку об удалении и заводим запись
   заново — беседа встаёт в список и помечена как восстановленная. */
export function restoreChat(chatId, title) {
  const k = String(chatId || '');
  if (!k) return;
  const now = Date.now();
  const st = storeLoad();
  st.back[k] = now;
  if (st.trash[k]) st.trash[k].off = now;
  const prev = st.saved[k] || {};
  const off = Number(prev.off || 0);
  st.saved[k] = { title: String(title || prev.title || 'Беседа').slice(0, 200),
                  at: Math.max(now, off + 1), off: off };
  storeSave(st); storePush(st);
}

export async function readChatList() {
  try {
    if (typeof caches === 'undefined' || !caches.open) return [];
    const box = await caches.open(LIST_CACHE);
    const hit = await box.match(listKey());
    if (!hit) return [];
    const data = await hit.json();
    if (!data || !data.list || !data.list.length) return [];
    /* Совсем старое оглавление не показываем: за неделю список бесед мог
       сильно поменяться, и мгновенный показ был бы уже не в помощь. */
    if (data.savedAt && (Date.now() - data.savedAt) > LIST_CACHE_TTL) {
      await box.delete(listKey());
      return [];
    }
    /* Удалённых бесед в копии уже нет — даже если запись писалась до того,
       как мы узнали об удалении. */
    return goneDrop(data.list);
  } catch (e) { return []; }
}

/* Сколько бесед в оглавлении на устройстве — это показывает панель
   «Источники», чтобы копия не была для вас невидимой. */
export async function chatListCopyCount() {
  try {
    if (typeof caches === 'undefined' || !caches.open) return -1;
    const box = await caches.open(LIST_CACHE);
    const hit = await box.match(listKey());
    if (!hit) return 0;
    const d = await hit.json();
    return (d && d.list && d.list.length) || 0;
  } catch (e) { return -1; }
}

export async function writeChatList(list) {
  try {
    if (!list || !list.length) return;
    if (typeof caches === 'undefined' || !caches.open) return;
    const keep = goneDrop(list)
      .slice()
      .sort((a, b) => Number(b.at || 0) - Number(a.at || 0))
      .slice(0, LIST_CACHE_MAX)
      .map((r) => ({ chatId: String(r.chatId || ''), title: String(r.title || 'Беседа'), at: Number(r.at || 0) }))
      .filter((r) => r.chatId);
    if (!keep.length) return;
    const box = await caches.open(LIST_CACHE);
    await box.put(listKey(), new Response(
      JSON.stringify({ list: keep, savedAt: Date.now() }),
      { headers: { 'Content-Type': 'application/json; charset=utf-8' } }
    ));
  } catch (e) { /* копия — дело необязательное */ }
}

/* Сведения о файлах (размер, дата, картинка-превью) — одним запросом на пачку.
   Один и тот же файл не спрашиваем дважды: держим недолгую память в браузере,
   чтобы предпросмотр открывался сразу. */
const detailMemory = new Map();
const DETAIL_TTL = 10 * 60 * 1000;
/* Сколько сведений о файлах держим в памяти и насколько «тяжёлую» картинку
   согласны держать. Раньше карта росла без предела: вместе с ней в памяти
   оставались картинки-вставки всех файлов за всю сессию — отсюда и тот
   огромный расход памяти, что виделся на долгой переписке. */
const DETAIL_MAX = 40;
const DETAIL_PIC_MAX = 200000;

/* Крупнее этого сам файл из сведений не берём: в памяти его держать незачем. */
const DETAIL_BODY_MAX = 8000000;

/* Сколько знаков разобранного текста держим в памяти на один файл: полный
   текст большого документа в памяти нам не нужен — его всегда можно
   спросить у службы заново. */
const DETAIL_TEXT_MAX = 60000;

/* Разобранный текст документа: служба отдаёт его по страницам, а внутри —
   кусочки текста и правила их оформления. Собираем только сам текст: из него
   получается читаемая заметка, по нему же ищем по беседе. */
function textFromDetail(detail) {
  const pages = (detail && detail.page_detail) || [];
  const out = [];
  pages.forEach((p) => {
    const raw = p && p.detail_content;
    if (!raw) return;
    let data = null;
    try { data = JSON.parse(raw); } catch (e) { data = null; }
    if (!data) return;
    const parts = [];
    /* Оформление и служебные пометки — не текст. */
    const skip = { baseStyle: 1, r: 1, rpr: 1, ppr: 1, t: 1, style: 1, s: 1 };
    const walk = (x, depth) => {
      if (x === null || x === undefined || depth > 14) return;
      if (typeof x === 'string') { const s = x.trim(); if (s) parts.push(s); return; }
      if (Array.isArray(x)) { x.forEach((v) => walk(v, depth + 1)); return; }
      if (typeof x !== 'object') return;
      if (typeof x.c === 'string') { const s = x.c.trim(); if (s) parts.push(s); return; }
      Object.keys(x).forEach((k) => { if (!skip[k]) walk(x[k], depth + 1); });
    };
    walk(data, 0);
    const t = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (t) out.push(t);
  });
  return out.join('\n\n').trim();
}

/* ---------- копия сведений о файлах на устройстве ----------
   Сведения о вложении (вид, размер, дата, картинка-превью) от показа к показу
   не меняются. Раньше они жили только в памяти: отпускались через десять минут
   и при сорока файлах, — и каждая новая загрузка беседы спрашивала их у службы
   заново, порой по десять секунд на пачку. Теперь они лежат на устройстве, как
   копия беседы и копия ответов. */
const INFO_CACHE = 'oblako-fileinfo-v1';
const INFO_CACHE_TTL = 7 * 24 * 3600 * 1000;
const INFO_CACHE_MAX = 800;          /* предохранитель от безмерного роста */
const INFO_ROW_MAX = 120000;          /* в сведениях бывают картинки-превью страниц */

let infoBox = null;
async function infoStore() {
  if (typeof caches === 'undefined' || !caches.open) return null;
  if (!infoBox) { try { infoBox = await caches.open(INFO_CACHE); } catch (e) { infoBox = null; } }
  return infoBox;
}
function infoKey(id) { return location.origin + '/filedetail/' + id; }

async function infoFromDevice(id) {
  const box = await infoStore();
  if (!box) return null;
  try {
    const hit = await box.match(infoKey(id));
    if (!hit) return null;
    const rec = await hit.json();
    if (!rec || !rec.info) return null;
    const at = Number(rec.at || 0);
    if (at && (Date.now() - at) > INFO_CACHE_TTL) { await box.delete(infoKey(id)); return null; }
    return { info: rec.info, at: at };
  } catch (e) { return null; }
}

async function infoToDevice(id, info) {
  if (!id || !info) return;
  const box = await infoStore();
  if (!box) return;
  try {
    /* Тяжёлое в копию не кладём. Сам файл служба отдаёт прямо в сведениях,
       но открываем мы его отдельным запросом; полный текст документа —
       по просьбе. Для показа в беседе хватает вида, размера, дат и картинки. */
    const light = Object.assign({}, info);
    light.content = '';
    light.text = '';
    if (light.pageImages && light.pageImages.length && (light.pageImages.join('').length > INFO_ROW_MAX / 2 || JSON.stringify(light).length > INFO_ROW_MAX)) light.pageImages = [];
    if (JSON.stringify(light).length > INFO_ROW_MAX) { light.pageImages = []; light.preview = ''; light.raw = ''; }
    await box.put(infoKey(id), new Response(JSON.stringify({ at: Date.now(), info: light }), { headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
    const keys = await box.keys();
    if (keys.length > INFO_CACHE_MAX) {
      for (let i = 0; i + INFO_CACHE_MAX < keys.length; i++) await box.delete(keyTextLike(keys[i]));
    }
  } catch (e) { /* копия — дело необязательное */ }
}

function keyTextLike(x) { return typeof x === 'string' ? x : String((x && x.url) || ''); }

/* Сколько вложений лежит в копии — это показывает панель «Источники»,
   чтобы копия не была для вас невидимой. */
export async function fileInfoCount() {
  const box = await infoStore();
  if (!box) return -1;
  try { return (await box.keys()).length; } catch (e) { return -1; }
}

export async function fileDetails(docIds, fresh, opt) {
  const ids = Array.from(new Set((docIds || []).filter(Boolean)));
  if (!ids.length) return {};
  const now = Date.now();
  const known = {};
  const need = [];
  /* Свежий запрос — это просьба «спроси у службы заново». Но когда свежей
     нужна только ссылка на вложение, годится и запись из копии на устройстве
     не старше указанного срока: так одна и та же пачка не спрашивается по
     нескольку раз при одной загрузке. */
  const freshOk = Number((opt && opt.staleMs) || 0);
  ids.forEach((id) => {
    const hit = detailMemory.get(id);
    if (!fresh && hit && now - hit.at < DETAIL_TTL) { known[id] = hit.info; return; }
    if (hit) detailMemory.delete(id);
    need.push(id);
  });
  /* Копия на устройстве: то, что уже известно, у службы не спрашиваем. */
  let rest = need;
  if (need.length) {
    const recs = await Promise.all(need.map((id) => infoFromDevice(id)));
    rest = [];
    need.forEach((id, i) => {
      const rec = recs[i];
      const ok = rec && (!fresh || (freshOk > 0 && (now - rec.at) < freshOk));
      if (ok) {
        known[id] = rec.info;
        detailMemory.set(id, { info: rec.info, at: rec.at || now });
      } else rest.push(id);
    });
  }
  if (!rest.length) return known;
  const map = Object.assign({}, known);
  const tAll = performance.now();
  /* Спрашиваем пачками — если файлов много, один запрос их не вмещает. Пачки
     идут враз, а не по очереди: каждая отвечает по нескольку секунд, и это
     ожидание друг за другом и было главным тормозом. */
  const CHUNK = 20;
  const chunks = (arr) => { const out = []; for (let i = 0; i < arr.length; i += CHUNK) out.push(arr.slice(i, i + CHUNK)); return out; };
  /* Полный вид (с картинкой-превью) просим только там, где картинка нужна, —
     у изображений, видео и звука. У остальных файлов содержимое в беседе не
     показывается вовсе, и тянуть его незачем: для подписи хватает краткого
     вида — вид, размер и даты. */
  const mediaSet = (opt && opt.media instanceof Set) ? opt.media : null;
  const fullIds = [];
  const lightIds = [];
  rest.forEach((id) => {
    if (mediaSet ? mediaSet.has(id) : !!fresh) fullIds.push(id);
    else lightIds.push(id);
  });
  const jobs = chunks(fullIds).map((part) => ({ part: part, detail: 'true' }))
    .concat(chunks(lightIds).map((part) => ({ part: part, detail: 'false' })));
  await Promise.all(jobs.map(async (job) => {
    const part = job.part;
    const tChunk = performance.now();
    let data = null;
    /* Одного сбоя достаточно, чтобы часть файлов осталась без сведений,
       поэтому повторяем запрос пачки один раз. */
    for (let attempt = 0; attempt < 2 && !data; attempt++) {
      try {
        data = await call('/ai/proxy/file/detaillist', { client_source: 1, need_detail: job.detail, doc_ids: part.join(',') });
      } catch (e) { data = null; }
      if (!data) await new Promise((r) => setTimeout(r, 300));
    }
    const items = (data && data.items) || (data && data.data && data.data.items) || [];
    items.forEach((it) => {
      if (!it || !it.show_doc_id) return;
      const first = it.detail && it.detail.page_detail && it.detail.page_detail[0];
      const pic = (first && (first.data || first.url)) || '';
      /* Сам файл служба часто отдаёт прямо в сведениях о нём. У ваших вложений
         это единственный путь: ссылки на них служба не выдаёт вовсе. */
      const body = String((first && (first.detail_content || first.content)) || '');
      /* Полный «вид» файла в памяти не держим: он тянет за собой самые
         крупные куски. Для показа хватает размера, даты и картинки. */
      const txt = textFromDetail(it.detail);
      const info = {
        /* Вид и имя так, как их пишет служба: по ним и подпись файла. */
        type: String(it.file_type || it.content_type || ''),
        title: String(it.title || ''),
        size: it.size,
        ctime: it.ctime,
        /* Время правки, отметка публикации и владелец файла. */
        mtime: it.utime,
        shared: Number(it.share_status || 0),
        shareTime: it.share_time,
        owner: it.is_owner !== false,
        /* Сколько страниц в документе и картинки-превью страниц. */
        pages: Number((it.detail && it.detail.total_page) || 0),
        pageImages: (((it.detail && it.detail.page_detail) || [])
          .map((p) => (p && (p.data || p.url)) || '').filter(Boolean)),
        /* Разобранный текст документа — для чтения и поиска по беседе. */
        text: txt.length > DETAIL_TEXT_MAX ? txt.slice(0, DETAIL_TEXT_MAX) : txt,
        /* Сам файл: пригодится тому, у кого нет адреса для показа. */
        content: body.length > DETAIL_BODY_MAX ? '' : body,
        preview: pic,
        raw: pic
      };
      map[it.show_doc_id] = info;
      /* В копию на устройстве — чтобы следующий показ не спрашивал заново. */
      infoToDevice(it.show_doc_id, info).catch(() => {});
      detailMemory.delete(it.show_doc_id);
      /* Очень большие вставки в память не кладём — только отдаём тому, кто
         спросил сейчас. */
      if (pic.length <= DETAIL_PIC_MAX && !info.content) {
        detailMemory.set(it.show_doc_id, { info: info, at: now });
        while (detailMemory.size > DETAIL_MAX) detailMemory.delete(detailMemory.keys().next().value);
      }
    });
    mark('сведения о файлах', performance.now() - tChunk, { спрошено: part.length, получено: items.length, вид: job.detail === 'true' ? 'полный' : 'краткий' });
  }));
  mark('сведения о файлах (итог)', performance.now() - tAll, { файлов: rest.length, полных: fullIds.length, кратких: lightIds.length });
  return map;
}

/* Дополняем вложения ссылками и размерами — как это делает сам клиент.
   opt.fast — сначала только лёгкий вид (подписи и размеры), а тяжёлый вид с
   картинками доезжает вслед и отдаётся через opt.onLate: текст ответа больше
   не ждёт файлов. Без этого всё собирается за один проход, как раньше. */
export async function enrichFiles(groups, opt) {
  const o = opt || {};
  const out = mergeFiles(groups).map((g) => ({
    media: g.media,
    files: (g.files || []).map((f) => Object.assign({}, f))
  }));
  /* Собираем показ из того, что уже известно. Картинка-превью могла ещё не
     прийти — тогда её место в сетке остаётся её же, а не уезжает в список
     обычных файлов: строки на экране не перескакивают. */
  const build = (splitMedia) => {
    const res = [];
    out.forEach((g) => {
      if (g.media === 'image' || g.media === 'video' || g.media === 'audio') {
        if (splitMedia) {
          /* Ничего не выбрасываем: у чего не нашлось картинки для показа,
             остаётся отдельной строкой — с видом файла и кнопкой скачивания. */
          const shown = g.files.filter((f) => !!(f.url || f.preview));
          const rest = g.files.filter((f) => !(f.url || f.preview));
          if (shown.length) res.push({ media: g.media, files: shown });
          if (rest.length) res.push({ media: 'file', files: rest });
        } else if (g.files.length) {
          res.push({ media: g.media, files: g.files });
        }
      } else res.push(g);
    });
    return dedupeGroups(res.filter((g) => g.files.length));
  };
  if (o.fast && typeof o.onLate === 'function') {
    /* Первый, короткий проход: только подписи и размеры, без тяжёлого вида. */
    let missing = 0;
    try { missing = await fillDetails(out.map((g) => g.files), false, { lightOnly: true, staleMs: o.staleMs || 0 }); } catch (e) { missing = 1; }
    const now = build(false);
    /* Сборка неполной не считается: недостающее доедет следующим проходом. */
    now.incomplete = false;
    /* Тяжёлый вид — фоном, после того как короткий показ уже ушёл наверх.
       Через небольшую задержку: так строки успевают встать на экран, и
       подстановка картинок их не сдвигает. */
    setTimeout(() => {
      (async () => {
        try {
          /* Полный вид спрашиваем только у тех файлов, что показываются
             картинкой или проигрывателем и ещё без превью. У остальных
             краткого вида достаточно, и повторно их не тревожим. */
          const late = [];
          out.forEach((g) => {
            if (g.media === 'image' || g.media === 'video' || g.media === 'audio') {
              g.files.forEach((f) => { if (f.doc_id && !f.preview) late.push(f); });
            }
          });
          if (!late.length) return;
          await fillDetails([late], true, { staleMs: 0 });
          const full = build(true);
          full.incomplete = false;
          try { o.onLate(full); } catch (e) { /* показ уже собран */ }
        } catch (e) { /* останемся на коротком виде */ }
      })();
    }, 0);
    return now;
  }
  const missing = await fillDetails(out.map((g) => g.files));
  const blocks = build(true);
  /* Если сведения о части файлов не пришли, помечаем сборку неполной:
     такую не запоминаем и при следующем открытии собираем заново. */
  blocks.incomplete = missing > 0;
  return blocks;
}

/* Дополняем файлы ссылкой на превью и размером — одним запросом на все doc_id. */
/* Сведения о файлах ответа: спрашиваем только то, чего ещё нет. */
/* Ясно ли, что файл — НЕ картинка, НЕ видео и НЕ звук. Решаем тем же
   правилом, каким беседа выбирает, как файл показать: если он не выходит ни
   картинкой, ни проигрывателем, то содержимое ему в ленте не нужно. */
function isPlainFile(f) {
  if (!f) return false;
  try { return kindOf(f) === 'file'; } catch (e) { return false; }
}

async function fillDetails(lists, force, opt) {
  const need = [];
  const media = new Set();
  /* lightOnly — просим только краткий вид у всех файлов сразу: он весит
     считаные килобайты и отвечает за полторы секунды. Так подписи и размеры
     показываются не дожидаясь картинок. */
  const lightOnly = !!(opt && opt.lightOnly);
  lists.forEach((fs) => (fs || []).forEach((f) => {
    if (!f.doc_id) return;
    if (force || !f.preview || f.size == null || f.pages == null) {
      need.push(f.doc_id);
      /* Краткий вид — только для тех файлов, у которых в беседе не бывает ни
         картинки, ни проигрывателя. Полный вид тянет за собой содержимое
         файла: на вашей вложенной сборке он весит 636 КБ и отвечает до
         двенадцати секунд, а краткий — 4 КБ и полторы секунды. */
      if (!lightOnly && !isPlainFile(f)) media.add(f.doc_id);
    }
  }));
  if (!need.length) return 0;
  let map = {};
  try { map = await fileDetails(need, force, { media: media, staleMs: (opt && opt.staleMs) || 0 }); } catch (e) { map = {}; }
  lists.forEach((fs) => (fs || []).forEach((f) => {
    const info = f.doc_id ? map[f.doc_id] : null;
    if (!info) return;
    if (info.type && !f.file_type && !f.content_type) f.file_type = info.type;
    if (info.title && (!f.title || f.title === 'Файл')) f.title = info.title;
    if (info.size != null) f.size = info.size;
    if (info.ctime != null) f.ctime = info.ctime;
    /* Время правки, отметка публикации, число страниц и разобранный текст
       документа: нужно, чтобы показать подробности прямо в ленте. */
    if (info.mtime != null) f.mtime = info.mtime;
    if (info.shared != null) f.shared = info.shared;
    if (info.shareTime) f.shareTime = info.shareTime;
    if (info.owner != null) f.owner = info.owner;
    if (info.pages != null) f.pages = info.pages;
    if (info.text) f.docText = info.text;
    if (info.pageImages && info.pageImages.length) f.pageThumbs = info.pageImages;
    if (!f.preview && info.preview) f.preview = info.preview;
    if (info.raw) { f.raw = info.raw; noteLink(f, 'det'); }
    if (!f.url) f.url = f.preview || '';
    f.url = toLocal(f.url);
    f.preview = toLocal(f.preview);
  }));
  return need.filter((id) => !map[id]).length;
}

/* Вложения, которые вы прикладывали сами: размер и превью тоже подтягиваем. */
/* Вложения: размер, вид и адрес каждый раз берём у службы заново.
   Так адрес всегда от того файла, который открываем, даже если в браузере
   остались старые записи. */
export async function enrichAttachments(items) {
  const list = (items || []).map((a) => Object.assign({}, a));
  /* Свежий вид нужен только ради ссылки на файл — она со временем перестаёт
     открываться. Записи из копии на устройстве моложе десяти минут для этого
     годятся: так одна и та же пачка не спрашивается при каждой загрузке. */
  await fillDetails([list], true, { staleMs: DETAIL_TTL });
  return list;
}

/* ---------- откуда взят адрес файла (для разработки) ----------
   Адрес файла приходит разными путями: из самого сообщения, из сведений о
   файле, по ссылке на скачивание, по номеру в хранилище. Чтобы было видно,
   какой путь сработал, удачный ответ помечаем на самом файле и пишем в общий
   список. Панель разработчика и шапка просмотра показывают эту пометку. */
const LINK_SRC = {
  msg:    { label: 'адрес из сообщения',   dot: 'device' },
  det:    { label: 'сведения о файле',     dot: 'device' },
  det2:   { label: 'сведения подробные',   dot: 'device' },
  dl:     { label: 'ссылка на скачивание', dot: 'storage' },
  dlchat: { label: 'скачивание по беседе', dot: 'storage' },
  num:    { label: 'номер в хранилище',    dot: 'storage' },
  cloud:  { label: 'облако по номеру',     dot: 'host' },
  own:    { label: 'своя копия в облаке',  dot: 'host' },
  snap:   { label: 'снимок из сообщения',  dot: 'snap' },
  was:    { label: 'адрес уже был',        dot: 'live' }
};
const linkSrcLog = [];
const linkSrcCount = Object.create(null);

export function linkSrcLabel(key) {
  const k = String(key || '');
  return (LINK_SRC[k] && LINK_SRC[k].label) || '';
}
export function linkSrcOf(f) { return String((f && f.linkSrc) || ''); }
export function markLinkSrc(f, key) { return noteLink(f, key); }
function noteLink(f, key) {
  const k = String(key || '');
  if (!k) return '';
  try { if (f && typeof f === 'object') f.linkSrc = k; } catch (e) { /* необязательно */ }
  linkSrcCount[k] = (linkSrcCount[k] || 0) + 1;
  const rec = { key: k, label: linkSrcLabel(k), dot: (LINK_SRC[k] && LINK_SRC[k].dot) || 'live',
    name: String((f && (f.filename || f.title || f.server_filename || f.name || f.doc_id)) || 'файл').slice(0, 56),
    at: Date.now() };
  linkSrcLog.push(rec);
  if (linkSrcLog.length > 200) linkSrcLog.shift();
  try {
    window.__linkSrcLog = linkSrcLog.slice(-50);
    console.log('%c[адрес файла]', 'color:#7c9cff', rec.name, '→', rec.label || k);
  } catch (e) { /* необязательно */ }
  return k;
}
export function linkSrcStats(tick) {
  void tick;
  return Object.keys(linkSrcCount)
    .map((k) => ({ key: k, label: linkSrcLabel(k) || k, n: linkSrcCount[k] }))
    .sort((a, b) => b.n - a.n);
}
export function linkSrcLogGet(tick) {
  void tick;
  return linkSrcLog.slice(-30).reverse().map((r) => ({ key: r.key, label: r.label, dot: r.dot,
    name: r.name, at: r.at, time: new Date(r.at).toLocaleTimeString('ru-RU') }));
}

/* Все номера одного и того же файла: у файлов из беседы служба знает их
   несколько, и на один из них может отвечать «file not support», а на
   другой — отдавать адрес. Поэтому спрашиваем по очереди. */
export function altIdsOf(f) {
  const x = f || {};
  const out = [];
  [x.doc_id, x.raw_docid, x.raw_id, x.db_doc_id, x.db_docid].forEach((v) => {
    const s = String(v || '');
    if (s && out.indexOf(s) < 0) out.push(s);
  });
  return out;
}

/* Ссылка на скачивание одного файла. Номера беседы передаём, когда они есть:
   по ним служба отдаёт адрес и для тех вложений, что пришли из переписки. */
export async function fileDownload(o) {
  const ids = ((o.ids && o.ids.length) ? o.ids : [o.docId]).map((v) => String(v || '')).filter(Boolean);
  const uniq = [];
  ids.forEach((v) => { if (uniq.indexOf(v) < 0) uniq.push(v); });
  let last = null;
  for (let k = 0; k < uniq.length; k++) {
    const q = { client_source: 1, doc_id: uniq[k], to_type: o.toType, transfer_path: '/', filename: o.filename || '' };
    if (o.chatId) q.chat_id = o.chatId;
    if (o.queryId) q.query_id = o.queryId;
    let data = null;
    try { data = await call('/ai/proxy/agent/filedownload', q); } catch (e) { data = null; }
    if (data && data.dlink) return data.dlink;
    if (data) last = data;
  }
  /* Одному файлу из беседы служба иногда адреса не даёт, а пачкой по той же
     беседе — даёт. Тогда берём адрес оттуда: файл тот же самый. */
  if (o.chatId || o.queryId) {
    try {
      const links = await filesDownload({ chatId: o.chatId, queryId: o.queryId, docIds: uniq.join(',') });
      if (links && links[0]) return links[0];
    } catch (e) { /* ниже объясним ответ службы */ }
  }
  throw new Error(downloadError(last));
}

/* Служба отвечает коротким кодом — переводим его на понятный язык.
   Так же ведёт себя и сам клиент: при нехватке прав он предлагает подписку. */
function downloadError(data) {
  const code = Number((data && (data.errno || data.code || data.error_code)) || 0);
  if (code === 410001) return 'Служба отдаёт такие файлы только по подписке. Нажмите «Поделиться» — по ссылке файл открывается и часто скачивается без подписки';
  if (code === 410044) return 'Этот тип файла служба не отдаёт на скачивание';
  return aiFriendly(data) || 'Скачать не получилось';
}

/* Открыть доступ к файлу по ссылке и получить эту ссылку.
   Так делает и сам клиент: сперва включает доступ, потом собирает адрес. */
export async function fileShare(docId, on) {
  if (!docId) return false;
  const res = await fetch('/ai/proxy/agent/share?' + enc({
    client_source: 1, doc_id: docId, enable_share: on === false ? 'false' : 'true'
  }), { method: 'POST', credentials: 'same-origin', headers: { Accept: 'application/json' } });
  let data = {};
  try { data = await res.json(); } catch (e) { data = {}; }
  if (data && data.errno && data.errno !== 0) throw new Error(aiFriendly(data));
  return true;
}

/* Номер владельца нужен для адреса ссылки. Берём его со страницы сайта. */
let ukCache = null;
export async function userKey() {
  if (ukCache !== null) return ukCache;
  ukCache = '';
  try {
    for (const page of ['/main', '/']) {
      const res = await fetch(page, { credentials: 'same-origin' });
      if (!res.ok) continue;
      const html = await res.text();
      const m = html.match(/"uk"\s*:\s*"?(\d+)/);
      if (m && m[1]) { ukCache = m[1]; break; }
    }
  } catch (e) { /* без номера соберём ссылку без него */ }
  return ukCache;
}

/* Адрес файла на самом сервисе.
   Вид вложения задаёт имя параметра — те же правила, что у самого клиента. */
export async function serviceShareUrl(f) {
  const src = (f && typeof f === 'object') ? f : { doc_id: f };
  const docId = String(src.doc_id || '');
  if (!docId) return '';
  const uk = await userKey();
  const q = new URLSearchParams({ pshare: '1' });
  if (uk) q.set('share_id', uk);
  const kind = src.shareKind || '';
  if (kind === 'document') q.set('word_doc_id', docId);
  else if (kind === 'webpage') q.set('doc_id', docId);
  else if (kind === 'office') q.set('office_doc_id', docId);
  else q.set('file_doc_id', docId);
  q.set('is_intermediate', '1');
  return location.origin + '/ai/share/agent?' + q.toString();
}

/* Публичная ссылка на файл: страница предпросмотра и прямой адрес самого
   файла. Ссылку выдаёт наш сервер (по паролю сайта — выдаёт тот, кто делится),
   а открывается она уже без пароля: доступ закрывает только сама метка и её
   срок. В адресе нет слов, из-за которых ссылку срезают блокировщики рекламы.
   Возвращает { url — страница предпросмотра, dl — прямая ссылка на файл }. */
export async function shareLink(f, hours) {
  const src = (f && typeof f === 'object') ? f : { doc_id: f };
  const docId = String(src.doc_id || '');
  if (!docId) return null;
  /* Адрес файла на сервисе недолговечен, а в памяти браузера старый адрес
     лежит неделями: если выдать ссылку со старым адресом, через несколько
     минут после её отправки она перестанет открываться — и целиком, и
     по частям. Поэтому перед выдачей ссылки спрашиваем свежий адрес заново,
     а к тому, что уже есть, отступаем только если свежий получить не вышло. */
  let raw = '';
  try {
    raw = await fileDownload({
      docId: docId, ids: altIdsOf(f), toType: '',
      filename: String(src.filename || src.title || src.name || ''),
      chatId: src.chat_id || src.chatId || '', queryId: src.query_id || src.queryId || ''
    });
  } catch (e) { raw = ''; }
  if (!raw) raw = await rawUrlOf(f, {
    chatId: src.chat_id || src.chatId || '',
    queryId: src.query_id || src.queryId || '',
    filename: String(src.filename || src.title || src.name || '')
  });
  if (!raw) throw new Error('Служба не отдала этот файл — ссылку не собрать');
  const body = { u: realUrl(raw), id: docId };
  const name = String(src.filename || src.title || src.name || '');
  if (name) body.name = name;
  if (src.size) body.size = String(src.size);
  if (hours) body.hours = String(hours);
  const res = await fetch('/api/sharelink', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  });
  let d = {};
  try { d = await res.json(); } catch (e) { d = {}; }
  if (!res.ok || !d || !d.url) throw new Error((d && d.msg) || 'Ссылку не выдало');
  return { url: d.url, dl: d.dl, exp: d.exp };
}



/* ---------- просмотр содержимого через местного помощника ---------- */

/* Адрес файла на их хранилище (с подписью) — его знает только помощник, наружу не отдаём. */
function code(u) {
  return btoa(unescape(encodeURIComponent(u))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const viewBase = '/tbview';

/* Наш служебный путь — обратно в настоящий внешний адрес. Нужен потому,
   что для показа и скачивания служба должна получить исходную ссылку,
   а не её местную замену. */
export function realUrl(u) {
  const s = String(u || '');
  if (s.indexOf('/tbfiles/') === 0) return 'https://storage.googleapis.com/' + s.slice(9);
  if (s.indexOf('/tbfiles') === 0) return 'https://storage.googleapis.com' + s.slice(8);
  return s;
}

/* Посмотреть, что внутри: архив, текст или документ. С согласием человека
   (dl) служба может взять архив целиком — тогда перечень собирается по нему. */
export function inspectUrl(raw, name, dl) {
  return viewBase + '/inspect?u=' + code(realUrl(raw)) + '&name=' + encodeURIComponent(name || '') + (dl ? '&dl=1' : '');
}

/* «Посмотреть со скачиванием»: архив берётся целиком только по явной
   просьбе человека — и при этом видно, сколько уже получено. */
export function unpackStart(raw, name) {
  return fetch(viewBase + '/unpack/start?u=' + code(realUrl(raw)) + '&name=' + encodeURIComponent(name || ''), { credentials: 'same-origin' })
    .then((r) => r.json()).catch(() => null);
}

export function unpackState(id) {
  return fetch(viewBase + '/unpack/state?id=' + encodeURIComponent(id || ''), { credentials: 'same-origin' })
    .then((r) => r.json()).catch(() => null);
}

/* Размер числом — человеку понятнее, чем байты. */
export function bytesText(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' Б';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' КБ';
  if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(1) + ' МБ';
  return (b / (1024 * 1024 * 1024)).toFixed(2) + ' ГБ';
}

/* Содержимое одной записи архива или самого файла. */
export function pieceUrl(raw, name, entry) {
  return viewBase + '/piece?u=' + code(realUrl(raw)) + '&name=' + encodeURIComponent(name || '') + '&entry=' + encodeURIComponent(entry || '');
}

/* Байты файла или записи архива — для показа и для скачивания. */
/* Продолжение текстового файла: следующая порция, начиная с указанного места. */
export function moreUrl(raw, name, from) {
  return viewBase + '/more?u=' + code(realUrl(raw)) + '&name=' + encodeURIComponent(name || '') + '&from=' + encodeURIComponent(String(from || 0));
}
export function blobUrl(raw, name, entry, dl) {
  return viewBase + '/file?u=' + code(realUrl(raw)) + '&name=' + encodeURIComponent(name || '') + '&entry=' + encodeURIComponent(entry || '') + (dl ? '&dl=1' : '');
}

/* Уменьшенная копия в списке и в окне показа: идёт через нашу службу, потому
   что она держит копию неделю и разрешает браузеру оставить её у себя — иначе
   значки перекачивались бы при каждом открытии списка. */
export function thumbUrl(raw) {
  return viewBase + '/thumb?u=' + code(realUrl(raw));
}

/* Опознавательный номер файла: служба называет его по-разному — у файлов
   из беседы он может лежать и в raw_docid. Без него не спросить ни адрес,
   ни ссылку на скачивание, поэтому смотрим все места сразу. */
export function docIdOf(f) {
  return String((f && (f.doc_id || f.raw_docid || f.raw_id || f.db_doc_id)) || '');
}

/* Сам файл из сведений о нём: байты вложения беседы. Ссылки на такие файлы
   служба не даёт, поэтому берём их здесь — тем же путём, каким их берёт сайт. */
/* Свой файл по имени. У вложения беседы номер часто не тот, по которому
   служба отдаёт сам файл, поэтому ищем его в своём облаке — там он и лежит. */
export async function findOwnFile(name, size) {
  const n = String(name || '').trim();
  if (!n) return null;
  let list = [];
  try { list = await search(n, { dir: '/', recursion: 1 }); } catch (e) { return null; }
  const bare = (v) => String(v || '').toLowerCase().replace(/\.[a-z0-9]{1,8}$/, '').trim();
  const base = bare(n);
  const same = (x) => String((x && x.server_filename) || '') === n;
  const like = (x) => bare(x && x.server_filename) === base;
  const bySize = (x) => !size || !x || !x.size || Math.abs(Number(x.size) - Number(size)) < 2;
  return (list || []).find((x) => same(x) && bySize(x))
    || (list || []).find((x) => like(x) && bySize(x))
    || (list || []).find(same)
    || null;
}

/* Похоже ли начало на упаковку: документы Word и таблицы — это упаковки. */
function looksZipHead(u) {
  return u.length > 4 && u[0] === 0x50 && u[1] === 0x4b;
}

/* Целая ли упаковка: в конце должна стоять запись о её оглавлении, и она
   должна сходиться с длиной файла. Иначе часть байтов потеряна. */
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

export async function bytesOfDetail(f) {
  const id = docIdOf(f);
  if (!id) return null;
  let info = null;
  try {
    const map = await fileDetails([id], true);
    info = map[id] || null;
  } catch (e) { return null; }
  const s = String((info && info.content) || '');
  if (s.length < 8) return null;
  try {
    /* Байты приходят знак-в-знак строкой; изредка служба шлёт их в base64. */
    /* Отдаём ровно байты файла — в том виде, в каком их ждёт разбор документа. */
    if (s.slice(0, 4) === 'UEsD') {
      const raw = atob(s);
      const buf = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) buf[i] = raw.charCodeAt(i) & 0xff;
      return buf.buffer;
    }
    const buf = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) buf[i] = s.charCodeAt(i) & 0xff;
    /* Упаковку берём только целиком: если служба отдала содержимое с потерей
       байтов, документ из него не собрать — тогда его заберут другим путём. */
    if (looksZipHead(buf) && !zipWhole(buf)) return null;
    return buf.buffer;
  } catch (e) { return null; }
}

/* Прямой адрес файла (с подписью службы) — берём из сведений о файле.
   ctx.fresh — просим адрес заново: и адрес из сообщения, и уже полученный
   раньше не берём, потому что подпись в них могла устареть. */
export async function rawUrlOf(f, ctx) {
  if (!f) return '';
  const c = ctx || {};
  if (c.fresh) { f.raw = ''; f.linkSrc = ''; }
  /* У файлов из беседы ссылка часто лежит под другим именем — смотрим все.
     При fresh этот адрес не берём: именно он и мог устареть. */
  if (!c.fresh && !f.raw) {
    const alt = f.url || f.dlink || f.raw_url || f.download_url || f.link || f.src || '';
    if (alt) { f.raw = alt; noteLink(f, 'msg'); f.linkAt = f.linkAt || Date.now(); }
  }
  if (f.raw) { if (!f.linkSrc) noteLink(f, 'was'); return f.raw; }
  const id = docIdOf(f);
  if (!id) return '';
  try {
    const map = await fileDetails([id]);
    const info = map[id] || {};
    f.raw = info.raw || '';
    if (f.raw) { noteLink(f, 'det'); f.linkAt = Date.now(); }
    /* В ленте сведения читаются кратко (там не нужны ни содержимое, ни
       снимки страниц), поэтому ссылки может не оказаться. Просим полный вид —
       но только для того файла, который человек открыл, а не для всей ленты. */
    if (!f.raw) {
      const full = await fileDetails([id], true);
      const fi = full[id] || {};
      f.raw = fi.raw || '';
      if (f.raw) { noteLink(f, 'det2'); f.linkAt = Date.now(); }
      if (fi.pages && !f.pages) f.pages = fi.pages;
      if (fi.pageImages && fi.pageImages.length && !f.pageThumbs) f.pageThumbs = fi.pageImages;
      if (fi.text && !f.docText) f.docText = fi.text;
      if (fi.size != null && f.size == null) f.size = fi.size;
    }
  } catch (e) { /* оставим пусто */ }
  /* Сведений о файле не хватило — спрашиваем ссылку на скачивание: по ней
     файл тоже открывается. Для вложений из беседы передаём её номера и
     перебираем все номера самого файла. */
  if (!f.raw) {
    try {
      f.raw = await fileDownload({
        docId: id, ids: altIdsOf(f), toType: (c.toType || ''), filename: (c.filename || ''),
        chatId: c.chatId || '', queryId: c.queryId || ''
      });
      if (f.raw) { noteLink(f, (c.chatId || c.queryId) ? 'dlchat' : 'dl'); f.linkAt = Date.now(); }
    } catch (e) { f.raw = ''; }
  }
  /* Вложение из беседы служба беседы часто не отдаёт вовсе («файл не
     поддерживается»). А сам файл лежит в хранилище, и там на него есть
     обычная ссылка: спрашиваем её по его хранилищному номеру. */
  if (!f.raw) {
    const nums = [f.doc_id, f.raw_docid, f.raw_id, f.db_doc_id, f.db_docid]
      .map((v) => String(v || '')).filter((v) => /^[0-9a-fA-F]{8,}$/.test(v));
    for (let k = 0; k < nums.length && !f.raw; k++) {
      try { f.raw = await downloadLink(nums[k]); if (f.raw) { noteLink(f, 'num'); f.linkAt = Date.now(); } } catch (e) { f.raw = ''; }
    }
  }
  return f.raw || '';
}
/* Скачать сразу несколько файлов беседы. Общий запрос служба почти всегда
   отклоняет, поэтому каждый файл спрашиваем по одному — тем же путём, каким
   скачивается одиночный файл. */
export async function filesDownload(ids) {
  const one = String((ids && ids.docIds) || '').split(',').map((v) => v.trim()).filter(Boolean);
  const links = [];
  for (let k = 0; k < one.length; k++) {
    const q = { client_source: 1, doc_id: one[k], transfer_path: '/', filename: '' };
    if (ids.chatId) q.chat_id = ids.chatId;
    if (ids.queryId) q.query_id = ids.queryId;
    try {
      const got = await call('/ai/proxy/agent/filedownload', q);
      if (got && got.dlink) links.push(got.dlink);
    } catch (e) {
      tlog('адрес файла по одному не вышел:', String(one[k]).slice(0, 12), String((e && e.message) || e));
    }
  }
  if (links.length) return links;
  /* Общий запрос — запасной путь: вдруг служба его всё-таки примет. */
  const body = { client_source: '1', chat_id: ids.chatId, query_id: ids.queryId, doc_ids: ids.docIds, transfer_path: '/' };
  let res;
  try {
    res = await fetch('/ai/proxy/agent/filedownloadbatch', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
  } catch (e) {
    tlog('пакетное скачивание недоступно:', String((e && e.message) || e));
    return [];
  }
  if (!res.ok) {
    tlog('пакетное скачивание служба отклонила:', res.status, '— файлы беру по одному');
    return [];
  }
  const data = await res.json();
  const files = (data && data.files) || [];
  return files.filter((f) => f && f.dlink).map((f) => f.dlink);
}

/* Вопрос агенту. Ответ приходит потоком: служба шлёт события, и в каждом
   лежит либо кусочек текста, либо готовые файлы. Имя события и сами
   данные приходят вместе, поэтому кадр разбираем целиком. */
export function agentStream(opts) {
  const h = opts || {};
  if (demoToggle) return { cancel() {} };
  const ctrl = new AbortController();
  /* Приложенные к вопросу файлы описываем их же номерами в облаке: номер
     объекта + имя + пометка аккаунта. Содержимое забирает сама служба из
     облака по этому номеру — адресов хранилища в вопросе нет вовсе, как и не
     должно быть: ссылка на узел раздачи живёт минуты и до помощника не
     доходит. */
  const acc = accPick();
  const atts = (h.attachments || []).map((a) => {
    const nm = String((a && (a.title || a.filename || a.name)) || '');
    const one = {
      doc_id: String((a && (a.doc_id || a.raw_docid)) || ''),
      name: nm,
      title: nm,
      source: (a && a.source !== undefined && a.source !== null) ? a.source : ''
    };
    if (acc) one.acc = acc;
    return one;
  }).filter((a) => a.doc_id);
  const body = {
    messages: [{ role: 'user', content: h.text, attachments: atts }],
    is_first: !!h.isFirst,
    is_rechat: false,
    chat_id: h.chatId || null,
    chat_scene: (h.chatScene === undefined || h.chatScene === null) ? 0 : h.chatScene
  };
  /* Возвращаемся к уже идущему ответу: служба заново отдаёт накопленный
     текст и продолжает с того же места. Привязываемся к тому же ответу по
     его номерам — новое сообщение при этом не заводится. */
  if (h.resume) {
    body.is_first = false;
    body.is_resume = true;
    if (h.queryId) body.query_id = h.queryId;
    if (h.messageId) body.id = h.messageId;
  }
  /* ended взводится только сбоем связи: отдельного «конца» у потока нет. */
  let ended = false;
  let shown = '';                       /* текст, который уже на экране */
  const takeText = (t, isDelta) => {
    const s = String(t === null || t === undefined ? '' : t);
    if (!s) return;
    if (isDelta !== false) {
      /* Кусок уже показан целиком (служба повторяет присланное) — не двоим. */
      if (s.length >= 8 && shown.indexOf(s) >= 0) return;
      shown += s;
      if (h.onText) h.onText(s);
      return;
    }
    /* Целый текст: продолжение показанного дописываем, тот же самый —
       пропускаем, другой — им и заменяем показанное. */
    if (s === shown || shown.indexOf(s) === 0) return;
    if (s.indexOf(shown) === 0) {
      const add = s.slice(shown.length);
      shown = s;
      if (h.onText) h.onText(add);
      return;
    }
    /* Отдельный кусок текста — например, подпись между блоками размышления.
       Служба присылает такой кусок дважды: сначала по частям (дельтой), а потом
       тем же текстом целиком. Целиком он уже показан — второй раз не выводим,
       иначе фраза встаёт в ответе дважды. */
    if (s.length >= 8 && shown.indexOf(s) >= 0) return;
    const piece = (shown ? '\n\n' : '') + s;
    shown += piece;
    if (h.onText) h.onText(piece);
  };
  const take = (ev) => {
    if (!ev) return;
    if (ev.kind === 'meta') { if (h.onMeta) h.onMeta(ev.ids); return; }
    if (ev.kind === 'step') { if (h.onStep) h.onStep(ev.payload); return; }
    if (ev.kind === 'text') { takeText(ev.text, ev.delta); return; }
    if (ev.kind === 'files') { if (ev.groups && ev.groups.length && h.onFiles) h.onFiles(ev.groups); return; }
    if (ev.kind === 'fail') { ended = true; throw new Error(ev.text || 'Связь с агентом прервалась'); }
  };
  fetch('/ai/proxy/agent/stream?' + enc({ language: 'ru', client_source: 1, clienttype: 0 }), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: ctrl.signal
  }).then(async (res) => {
    if (!res.ok || !res.body) {
      let msg = '';
      try { const t = await res.text(); const j = JSON.parse(t); msg = aiFriendly(j); } catch (e) { msg = ''; }
      throw new Error(msg || ('Сервис ответил кодом ' + res.status));
    }
    const rd = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let evName = '';
    let dataLines = [];
    const flush = () => {
      if (!dataLines.length && !evName) return;
      const frame = parseFrame(dataLines.join('\n'), evName);
      evName = '';
      dataLines = [];
      if (frame) frameEvents(frame).forEach(take);
    };
    /* Одна строка потока. Служба умеет отказать целым кадром без имени события:
       в теле лежит только код ошибки и её слова — так приходит отказ по
       нечитаемому вложению («convert file err»). Такую строку за текст ответа
       не выдаём: это отказ, и о нём надо сказать, а не ждать ответа вечно. */
    const handleLine = (line0) => {
      const line = line0.charAt(line0.length - 1) === '\r' ? line0.slice(0, -1) : line0;
      if (line === '') { flush(); return; }
      if (line.charAt(0) === ':') return;                 /* пульс связи */
      const m = /^([a-zA-Z_]+):[ \t]?(.*)$/.exec(line);
      if (!m) {
        let obj = null;
        if (line.charAt(0) === '{') { try { obj = JSON.parse(line); } catch (e) { obj = null; } }
        if (obj && typeof obj === 'object' && Number(obj.errno || 0)) {
          take({ kind: 'fail', text: serviceErrorText(obj) });
          return;
        }
        take({ kind: 'text', text: line, delta: true });
        return;
      }
      if (m[1] === 'event') evName = m[2].trim();
      else if (m[1] === 'data') dataLines.push(m[2]);
    };
    /* Цикл выходит либо по обрыву связи (ended), либо когда соединение
       действительно закрылось (step.done). Ни то, ни другое не считается
       концом ответа: конец определяет беседа. */
    while (!ended) {
      const step = await rd.read();
      if (step.done) break;
      buf += dec.decode(step.value, { stream: true });
      /* Любой байт из потока — признак живой связи. Служба шлёт и служебные
         пометки без нового текста: по ним видно, что поток жив, хотя лента
         шагов сейчас не растёт. Это и есть настоящий признак молчания. */
      if (h.onBytes) { try { h.onBytes(step.value.length); } catch (e) { /* пусть */ } }
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(handleLine);
    }
    /* Последняя строка может прийти без перевода строки на конце: без этого
       её содержимое терялось — вместе с отказом службы и ответом на вопрос. */
    if (buf) { const last = buf; buf = ''; handleLine(last); }
    flush();
    if (h.onDone) h.onDone();
  }).catch((e) => {
    if (e && e.name === 'AbortError') return;
    if (h.onFail) h.onFail(e);
  });
  return { cancel() { try { ctrl.abort(); } catch (e) {} } };
}

/* Кадр бывает либо готовым набором, либо просто строкой текста. */
function parseFrame(raw, evName) {
  const s = String(raw === null || raw === undefined ? '' : raw).trim();
  const name = String(evName || '').trim();
  if (s && (s.charAt(0) === '{' || s.charAt(0) === '[')) {
    let frame = null;
    try { frame = JSON.parse(s); } catch (e) { frame = null; }
    if (frame && typeof frame === 'object') {
      if (!frame.event && !frame.type && name) frame.event = name;
      return frame;
    }
  }
  if (s) return { event: name || 'answer_delta', data: s };
  return name ? { event: name, data: '' } : null;
}

/* Достаём из кадра кусочки текста и готовые файлы. */
function frameEvents(frame) {
  const out = [];
  if (!frame || typeof frame !== 'object') return out;
  const name = String(frame.event || frame.type || '').trim() || 'answer_delta';
  if (name === 'ping') return out;
  /* Служба умеет отказать сразу и без имени события: в кадре только код
     ошибки и её слова — так приходит отказ по нечитаемому вложению
     («convert file err»). Пропустить такой кадр нельзя: показ тогда ждёт
     ответа, которого уже не будет, и висит на «Ответ ещё готовится». */
  const bad = Number(frame.errno || 0);
  if (bad) {
    out.push({ kind: 'fail', text: serviceErrorText(frame) });
    return out;
  }
  /* Номера беседы и ответа лежат внутри кадра: запоминаем их на каждом
     событии — по ним можно вернуться к тому же ответу после перезагрузки. */
  const ids = idsFromFrame(frame);
  if (ids) out.push({ kind: 'meta', ids: ids });
  /* Внутри кадра лежит само событие ответа: из него собирается лента шагов. */
  const step = stepPayload(frame);
  if (step) out.push({ kind: 'step', payload: step });
  if (name === 'error') {
    out.push({ kind: 'fail', text: serviceErrorText(frame) });
    return out;
  }
  if (name === 'answer_delta') {
    const t = textPiece(frame.data) || textPiece(frame);
    if (t) out.push({ kind: 'text', text: t, delta: true });
    return out;
  }
  if (name === 'text') {
    const t = textPiece(frame.data) || textPiece(frame);
    if (t) out.push({ kind: 'text', text: t, delta: frame.delta === true });
    return out;
  }
  /* Всё прочее: карточки, готовые файлы, служебные пометки. Идём по
     вложенным наборам и берём оттуда то, что можно показать. */
  const known = [];
  const queue = [frame, frame.data];
  while (queue.length) {
    const box = queue.shift();
    if (!box || typeof box !== 'object' || known.indexOf(box) >= 0) continue;
    known.push(box);
    ['result', 'data', 'output', 'metadata', 'message'].forEach((k) => {
      let inner = box[k];
      if (inner === undefined || inner === null) return;
      if (typeof inner === 'string') {
        const s = inner.trim();
        if (!s || (s.charAt(0) !== '{' && s.charAt(0) !== '[')) return;
        try { inner = JSON.parse(s); } catch (e) { return; }
      }
      if (inner && typeof inner === 'object') queue.push(inner);
    });
    if (String(box.type || '') === 'text') {
      const t = textPiece(box);
      if (t) out.push({ kind: 'text', text: t, delta: box.delta === true });
    }
    fileGroupsFromEvent(box).forEach((g) => out.push({ kind: 'files', groups: [g] }));
  }
  /* Отдельного события «конец» у потока нет: служба его не присылает и
     соединение не закрывает. Молчание потока — не конец ответа. Закрыт ли
     обмен, видно только по самой беседе, и решает по ней обработчик конца
     потока (onDone). */
  return out;
}

/* Человеческий текст ошибки из кадра. Служба прячет его в разных обёртках:
   то строкой, то внутри «result» отдельным набором — достаём фразу, где бы
   она ни лежала, чтобы показать ровно то, что сказала служба. */
function serviceErrorText(frame) {
  const boxes = [];
  const words = [];
  const queue = [frame, frame && frame.data];
  const put = (v) => {
    const s = String(v === null || v === undefined ? '' : v).trim();
    if (s && s.length <= 200) words.push(s);
  };
  while (queue.length) {
    const box = queue.shift();
    if (!box || typeof box !== 'object' || boxes.indexOf(box) >= 0) continue;
    boxes.push(box);
    ['show_msg', 'showMsg', 'desc', 'description', 'reason'].forEach((k) => put(box[k]));
    ['result', 'data', 'error', 'errors', 'message', 'msg', 'detail'].forEach((k) => {
      let v = box[k];
      if (v === undefined || v === null) return;
      if (typeof v === 'number') { put('код ' + v); return; }
      if (typeof v === 'string') {
        const s = v.trim();
        if (!s) return;
        if (s.charAt(0) === '{' || s.charAt(0) === '[') {
          try { v = JSON.parse(s); } catch (e) { put(s); return; }
        } else { put(s); return; }
      }
      if (v && typeof v === 'object') queue.push(v);
    });
    /* Внутри «error» фраза может лежать под своим именем. */
    if (box.error && typeof box.error === 'object') {
      ['message', 'msg', 'text'].forEach((k) => put(box.error[k]));
    }
  }
  const uniq = words.filter((w, i) => words.indexOf(w) === i);
  return uniq.slice(0, 3).join(' · ').slice(0, 220);
}

/* Правда о состоянии ответа — по данным самой службы, а не по догадкам.
   Строка ответа появляется сразу после вопроса: нет отметки «ответ готов» —
   служба ещё работает; отметка есть — ответ закончен; строки вовсе нет —
   вопрос не принят. Тот же приём используют и сторонние наблюдатели. */
export async function agentAnswerState(chatId) {
  if (demoToggle || !chatId) return { ok: false };
  try {
    const page = await messageList(chatId, 1, Date.now(), 6);
    const list = page.list || [];
    const last = list[list.length - 1] || null;
    let lastAi = null;
    let lastUser = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if (!lastAi && m.role === 'ai') lastAi = m;
      if (!lastUser && m.role === 'user') lastUser = m;
      if (lastAi && lastUser) break;
    }
    const created = !!(last && last.role === 'ai');
    /* Ответ могли остановить — тогда над ним никто не работает. */
    const canceled = !!(lastAi && lastAi.canceled);
    return {
      ok: true,
      name: page.name || '',
      created: created,
      canceled: canceled,
      running: !!(created && lastAi && !lastAi.answerTime && !canceled),
      done: !!(lastAi && lastAi.answerTime > 0 && !canceled),
      question: (lastUser && String(lastUser.text || '').trim()) || '',
      asset: (lastAi && lastAi.asset) || null,
      queryId: (lastAi && lastAi.queryId) || '',
      messageId: (lastAi && lastAi.messageId) || ''
    };
  } catch (e) {
    return { ok: false, error: (e && e.message) || 'сбой связи' };
  }
}

/* Беседа, в которой лежит наш вопрос. Нужна, когда поток оборвался раньше,
   чем служба успела назвать номер беседы: ищем её по списку бесед аккаунта. */
export async function findChatByQuestion(question, tries) {
  if (demoToggle) return null;
  const clean = (t) => String(t === null || t === undefined ? '' : t).replace(/\s+/g, ' ').trim().slice(0, 120);
  const want = clean(question);
  if (!want) return null;
  let list = [];
  try {
    const res = await recordList();
    list = Array.isArray(res) ? res : ((res && res.list) || []);
  } catch (e) { return null; }
  const picks = list.slice(0, Math.max(1, tries || 4));
  for (const c of picks) {
    try {
      const st = await agentAnswerState(c.chatId);
      if (st && st.ok && clean(st.question) === want) return { chatId: c.chatId, state: st };
    } catch (e) { /* смотрим следующую беседу */ }
  }
  return null;
}

/* ---------- Общий замок беседы ----------
   Ответ по беседе служба ведёт в одиночку. Если вопрос в одну и ту же беседу
   уйдёт сразу из двух вкладок, они начнут мешать друг другу. Поэтому вкладки
   договариваются между собой через саму службу: первая ставит отметку «эту
   беседу веду я» и время от времени подтверждает, что ответ ещё идёт; вторая
   видит отметку и не отправляет вопрос. Если отметок нет (адрес недоступен
   или закрыт входом), всё работает как раньше — вопрос уходит без ожидания.
   Номер вкладки живёт в памяти одной вкладки браузера, поэтому перезагрузка
   страницы не превращает вкладку в «чужую». */

const LOCK_BASE = '/tbaichat/';
const lockId = () => {
  try {
    let id = sessionStorage.getItem('tb_ai_tab');
    if (!id) {
      id = 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      sessionStorage.setItem('tb_ai_tab', id);
    }
    return id;
  } catch (e) { return 'w' + Math.random().toString(36).slice(2, 10); }
};
export const LOCK_TAB = lockId();

async function lockAsk(act, chatId) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const tm = ctl ? setTimeout(() => { try { ctl.abort(); } catch (e) { /* уже закрыт */ } }, 4000) : 0;
  try {
    const state = act === 'state';
    const res = await fetch(LOCK_BASE + act + (state ? '?' + enc({ chat: chatId, who: LOCK_TAB }) : ''), {
      method: state ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: state
        ? { Accept: 'application/json' }
        : { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: state ? undefined : JSON.stringify({ chat: chatId, who: LOCK_TAB }),
      signal: ctl ? ctl.signal : undefined
    });
    if (!res.ok) return { ok: false, off: true };
    const data = await res.json();
    return data && typeof data === 'object' ? data : { ok: false, off: true };
  } catch (e) {
    return { ok: false, off: true };
  } finally { if (tm) clearTimeout(tm); }
}

export const chatState = (chatId) => lockAsk('state', chatId);
export const chatClaim = (chatId) => lockAsk('claim', chatId);
export const chatSteal = (chatId) => lockAsk('steal', chatId);
export const chatPing = (chatId) => lockAsk('ping', chatId);
export const chatFree = (chatId) => lockAsk('free', chatId);

/* Приём ответа на сервере (шаг 2/3): страница заводит задание на нашем сервере
   и спрашивает «что нового» — к файлу ответа сама не ходит. Ответ переживает
   перезагрузку и закрытую вкладку.*/
const JOB_BASE = '/tbaijob/';

async function jobAsk(act, chatId, extra) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const tm = ctl ? setTimeout(() => { try { ctl.abort(); } catch (e) { /* уже закрыт */ } }, 4000) : 0;
  try {
    const state = act === 'state';
    const res = await fetch(JOB_BASE + act + (state ? '?' + enc({ chat: chatId }) : ''), {
      method: state ? 'GET' : 'POST',
      credentials: 'same-origin',
      headers: state
        ? { Accept: 'application/json' }
        : { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: state ? undefined : JSON.stringify(Object.assign({ chat: chatId }, extra || {})),
      signal: ctl ? ctl.signal : undefined
    });
    if (!res.ok) return { ok: false, off: true };
    const data = await res.json();
    return data && typeof data === 'object' ? data : { ok: false, off: true };
  } catch (e) {
    return { ok: false, off: true };
  } finally { if (tm) clearTimeout(tm); }
}

/* Завести (или продолжить) приём ответа в этой беседе на сервере. */
export const jobStart = (chatId, opts) => jobAsk('start', chatId, opts);
/* Что нового в приёме ответа: текст, файлы, состояние. */
export const jobState = (chatId) => jobAsk('state', chatId);
/* Убрать задание. */
export const jobStop = (chatId) => jobAsk('stop', chatId);

/* Внутреннее событие ответа (что именно прислала служба в этом кадре). */
function stepPayload(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const d = frame.data;
  if (!d || typeof d !== 'object') return null;
  let r = d.result;
  if (typeof r === 'string') {
    const s = r.trim();
    if (!s || s.charAt(0) !== '{') return null;
    try { r = JSON.parse(s); } catch (e) { return null; }
  }
  if (!r || typeof r !== 'object' || typeof r.type !== 'string') return null;
  /* Общий снимок ответа приходит без имени вида: в нём сразу все части
     ответа, в том числе счёт токенов. Даём ему своё имя, иначе он теряется
     по дороге. */
  if (!r.type) {
    if (!Array.isArray(r.output)) return null;
    r.type = 'answer_snapshot';
  }
  return r;
}

/* Номера беседы, вопроса и сообщения. В кадре они спрятаны внутри
   вложенных наборов, поэтому обходим их и достаём то, что нужно. */
function idsFromFrame(frame) {
  if (!frame || typeof frame !== 'object') return null;
  const got = {};
  const seen = [];
  const queue = [frame];
  while (queue.length) {
    const box = queue.shift();
    if (!box || typeof box !== 'object' || seen.indexOf(box) >= 0) continue;
    seen.push(box);
    ['echat_id', 'chat_id', 'equery_id', 'query_id', 'message_id'].forEach((k) => {
      const v = box[k];
      if (v !== undefined && v !== null && v !== '' && got[k] === undefined) got[k] = v;
    });
    ['result', 'data', 'output', 'metadata', 'message'].forEach((k) => {
      let inner = box[k];
      if (inner === undefined || inner === null) return;
      if (typeof inner === 'string') {
        const s = inner.trim();
        if (!s || (s.charAt(0) !== '{' && s.charAt(0) !== '[')) return;
        try { inner = JSON.parse(s); } catch (e) { return; }
      }
      if (inner && typeof inner === 'object') queue.push(inner);
    });
  }
  const ids = {
    chatId: got.echat_id || got.chat_id || '',
    queryId: got.equery_id || got.query_id || '',
    messageId: got.message_id || ''
  };
  if (!ids.chatId && !ids.queryId && !ids.messageId) return null;
  return ids;
}

/* Текст из набора: у разных событий он лежит под разными именами. */
function textPiece(x) {
  if (x === null || x === undefined) return '';
  if (typeof x === 'string') return x;
  if (typeof x !== 'object') return '';
  const keys = ['text', 'delta', 'content', 'answer', 'message'];
  for (let i = 0; i < keys.length; i++) {
    const v = x[keys[i]];
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

/* Счёт токенов по уже готовому ответу. Служба отдаёт его в общем снимке
   ответа, а снимок можно получить, попросив поток по возврату к этому
   ответу — даже если ответ закончился давно. Читаем поток ровно до снимка
   и сразу закрываем: сам ответ нам не нужен. */
export async function aiUsage(o) {
  if (demoToggle) return null;
  const ids = o || {};
  if (!ids.chatId || !ids.messageId) return null;
  const ctrl = new AbortController();
  const stop = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, 20000);
  const body = {
    messages: [{ role: 'user', content: '', attachments: [] }],
    is_first: false,
    is_rechat: false,
    chat_id: ids.chatId,
    chat_scene: 0,
    is_resume: true,
    query_id: ids.queryId || '',
    id: ids.messageId
  };
  try {
    const res = await fetch('/ai/proxy/agent/stream?' + enc({ language: 'ru', client_source: 1, clienttype: 0 }), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!res.ok || !res.body) return null;
    const rd = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const take = (rr) => {
      if (!rr || typeof rr !== 'object') return null;
      const items = Array.isArray(rr.output) ? rr.output : [rr];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const m = it && it.metadata;
        if (it && String(it.type) === 'token_stat' && m && m.usage) {
          return { usage: m.usage, model: m.model || '' };
        }
      }
      return null;
    };
    for (;;) {
      const part = await rd.read();
      if (part.done) break;
      buf += dec.decode(part.value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line.indexOf('data:') !== 0) continue;
        let j;
        try { j = JSON.parse(line.slice(5).trim()); } catch (e) { continue; }
        if (!j || j.event !== 'generating') continue;
        const r = (j.data && j.data.result) || '';
        if (!r) continue;
        let rr;
        try { rr = JSON.parse(r); } catch (e) { continue; }
        const got = take(rr);
        if (got) { try { ctrl.abort(); } catch (e) {} return got; }
      }
    }
  } catch (e) { /* поток закрылся — не беда */ }
  clearTimeout(stop);
  return null;
}

/* Остановить ответ. Как в официальном клиенте: об остановке сообщаем самой
   службе — тогда обмен закрывается у неё, и после перезагрузки страницы
   этот ответ уже не числится идущим. */
export async function aiStop(o) {
  if (demoToggle) return true;
  const ids = o || {};
  try {
    await fetch('/ai/proxy/agent/querycancel?' + enc({ client_source: 1 }), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_source: 1, chat_id: ids.chatId, query_id: ids.queryId, message_id: ids.messageId })
    });
  } catch (e) { /* не критично: ответ всё равно останавливаем у себя */ }
  return true;
}

/* Удалить беседу. */
export async function aiDelete(chatId) {
  if (demoToggle || !chatId) return true;
  try {
    await fetch('/ai/proxy/agent/chatdel?' + enc({ client_source: 1 }), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_source: 1, chat_id: chatId })
    });
  } catch (e) { /* оставим как есть */ }
  return true;
}

function aiFriendly(e) {
  if (e && e.errno === 2) return 'Для диалога с ИИ-агентом нужен вход в аккаунт. Войдите и вернитесь на эту страницу.';
  if (e && e.message) return e.message;
  return 'Чат сейчас недоступен';
}

function errText(data) {
  if (!data) return 'Пустой ответ сервера';
  if (data.errno === -6 || data.errcode === -6) return 'Чтобы увидеть свои файлы, войдите в аккаунт — кнопка «Войти» справа сверху.';
  if (typeof data.errno === 'number' && data.errno !== 0) {
    return 'Сервер вернул ошибку ' + data.errno + (data.errmsg ? ' (' + data.errmsg + ')' : '');
  }
  return 'Неожиданный ответ сервера';
}

async function demoList(dir, opt) {
  await new Promise((r) => setTimeout(r, 180));   // лёгкая задержка, как у настоящего запроса
  const key = dir || '/';
  const items = DEMO_FILES[key];
  if (!items) return [];
  const list = items.slice();
  const order = (opt && opt.order) || 'time';
  const desc = (opt && opt.desc) === 0 ? 1 : -1;   // 1 = по убыванию у сайта, значит -1 у нас
  if (order === 'name') list.sort((a, b) => a.server_filename.localeCompare(b.server_filename) * desc);
  else if (order === 'size') list.sort((a, b) => (a.size - b.size) * -desc);
  else list.sort((a, b) => (a.server_ctime - b.server_ctime) * -desc);
  return list;
}

/* ---------- очистка копий ----------
   Копии, которые ускоряют показ беседы, живут в двух местах: на нашем
   сервере (файлы ответов и беседы, взятые из хранилища) и на самом
   устройстве (хранилище браузера). Эти две просьбы стирают их, чтобы
   беседа собралась заново — прямо из хранилища. */

/* Стереть копии на нашем сервере. Вид: files/answers — файлы беседы,
   preview — временные копии просмотра, all — и то и другое. */
export async function purgeServer(what) {
  const kind = (what === 'files' || what === 'answers' || what === 'preview') ? what : 'all';
  const res = await fetch('/tbview/purge?what=' + encodeURIComponent(kind), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' }
  });
  if (!res.ok) throw new Error('Сервер ответил кодом ' + res.status);
  return await res.json();
}

/* Стереть копии на устройстве: файлы ответов, беседы, оглавление бесед и
   сведения о файлах — всё это лежит в хранилище браузера. Вместе с ними
   отпускаем и недолгую память о сведениях, чтобы после очистки всё читалось
   заново. Возвращаем, сколько хранилищ убрали. */
export async function purgeDevice() {
  const names = [ANSWER_CACHE, CHAT_CACHE, CHAT_CACHE_OLD, LIST_CACHE, INFO_CACHE];
  let n = 0;
  if (typeof caches !== 'undefined' && caches.delete) {
    for (const name of names) {
      try { if (await caches.delete(name)) n++; } catch (e) { /* необязательно */ }
    }
  }
  try { answerKeep.clear(); } catch (e) { /* необязательно */ }
  try { detailMemory.clear(); } catch (e) { /* необязательно */ }
  infoBox = null;
  return n;
}

/* ============================================================
   Припомненное содержимое файлов.

   Открытый файл помним содержимым, чтобы, вернувшись к нему (из истории или
   просто открыв ещё раз), показать его сразу и не спрашивать службу заново.

   Две ступени, как это принято в браузерных приложениях:
   1) быстрая память самой страницы (живёт до перезагрузки) — ей достаётся
      всё, что сейчас открыто;
   2) постоянное хранилище браузера (IndexedDB) — переживает перезагрузку и
      закрытие страницы, в отличие от обычных настроек-строк.

   Что кладём: тексты и документы целиком — крупные сжимаем, чтобы не занимать
   место; у упаковок — перечень записей и те записи, что уже открывали (их и
   показываем без новой загрузки); сам архив целиком не тянем. Картинки, звук
   и видео содержимым не помним: их адреса коротко живут, зато у записи в
   истории есть снимок.

   Хранилище не даёт разрастись: не больше KEEP_MAX записей, старые уходят,
   у упаковки — не больше ARC_MAX записей и ARC_SUM места всего. Любая ошибка
   хранилища (места нет, закрыто правилом) просто означает «не помним» —
   открытие файла от этого не ломается.
   ============================================================ */

import { pvKeyIn, pvHasScope } from './pvscope.js';

const DB_NAME = 'oblako-pv';
const DB_STORE = 'pv';
const MEM_MAX = 24;        /* сколько записей держим в памяти страницы */
const KEEP_MAX = 40;       /* сколько записей держим в постоянном хранилище */
const BIG_MAX = 16000000;  /* знаков: больше — содержимое целиком не кладём */
const ZIP_AT = 60000;      /* знаков: с этого размера текст кладём сжатым */
const LIST_MAX = 300;      /* сколько записей перечня упаковки кладём */
const ARC_MAX = 12;        /* сколько открытых записей упаковки помним */
const ARC_ONE = 4 * 1024 * 1024;  /* байт: запись крупнее не помним */
const ARC_SUM = 24 * 1024 * 1024; /* байт: всего на записи одной упаковки */

const MEM = new Map();
/* Открытые записи упаковки, прочитанные раньше, чем сама запись архива легла
   в историю: придерживаем их и подложим в ту же минуту. */
const PEND = new Map();
let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((res) => {
    try {
      if (typeof indexedDB === 'undefined' || !indexedDB) { res(null); return; }
      const rq = indexedDB.open(DB_NAME, 1);
      rq.onupgradeneeded = () => {
        const db = rq.result;
        if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE, { keyPath: 'key' });
      };
      rq.onsuccess = () => res(rq.result || null);
      rq.onerror = () => res(null);
      rq.onblocked = () => res(null);
    } catch (e) { res(null); }
  });
  return dbPromise;
}

function withStore(mode, job) {
  return openDb().then((db) => {
    if (!db) return null;
    return new Promise((res) => {
      try {
        const tx = db.transaction(DB_STORE, mode);
        const store = tx.objectStore(DB_STORE);
        let out = null;
        job(store, (v) => { out = v; });
        tx.oncomplete = () => res(out);
        tx.onerror = () => res(null);
        tx.onabort = () => res(null);
      } catch (e) { res(null); }
    });
  }).catch(() => null);
}

function idbGet(key) {
  return withStore('readonly', (store, done) => {
    const rq = store.get(key);
    rq.onsuccess = () => { done((rq.result && !rq.result.dropped) ? rq.result : null); };
  });
}

function memPut(key, rec) {
  MEM.delete(key);
  MEM.set(key, rec);
  while (MEM.size > MEM_MAX) MEM.delete(MEM.keys().next().value);
}

/* Сжатие и разжатие: крупный текст в хранилище лежит запакованным, а на
   странице снова становится текстом. Нет такого устройство в браузере —
   просто кладём как есть. */
async function packStr(text) {
  const t = String(text || '');
  if (!t) return null;
  try {
    if (typeof CompressionStream === 'undefined') return null;
    const cs = new CompressionStream('gzip');
    const w = cs.writable.getWriter();
    w.write(new TextEncoder().encode(t));
    w.close();
    const ab = await new Response(cs.readable).arrayBuffer();
    return new Uint8Array(ab);
  } catch (e) { return null; }
}

async function unpackStr(u8) {
  try {
    if (!u8 || typeof DecompressionStream === 'undefined') return '';
    const ds = new DecompressionStream('gzip');
    const w = ds.writable.getWriter();
    w.write(u8);
    w.close();
    const ab = await new Response(ds.readable).arrayBuffer();
    return new TextDecoder().decode(ab);
  } catch (e) { return ''; }
}

/* Быстрая проверка памяти страницы — без ожидания хранилища. */
export function pvMemoGet(key) {
  const k = pvKeyIn(key);
  return k ? (MEM.get(k) || null) : null;
}

/* Достать припомненное: сначала память страницы, потом постоянное хранилище. */
export async function pvGet(key) {
  const k = pvKeyIn(key);
  if (!k) return null;
  const inMem = MEM.get(k);
  if (inMem) return inMem;
  const got = await idbGet(k);
  if (!got) return null;
  let rec = got;
  /* Содержимое лежало сжатым — разжимаем, чтобы окно показало его как обычно. */
  if (rec.packed) {
    rec = Object.assign({}, rec, {
      text: await unpackStr(rec.ztext),
      html: await unpackStr(rec.zhtml),
      entryText: await unpackStr(rec.zent),
      packed: false, ztext: null, zhtml: null, zent: null
    });
  }
  memPut(k, rec);
  return rec || null;
}

/* Как запись ляжет в хранилище: слишком длинное содержимое не кладём целиком,
   оставляя строки для показа. */
function fit(rec) {
  const r = Object.assign({}, rec);
  const weight = String(r.text || '').length + String(r.html || '').length +
    String(r.entryText || '').length;
  if (r.mode !== 'archive' && weight > BIG_MAX) {
    r.full = false;
    r.html = '';
    r.text = '';
    r.entryText = '';
  } else {
    r.full = true;
  }
  if (Array.isArray(r.list) && r.list.length > LIST_MAX) {
    r.list = r.list.slice(0, LIST_MAX);
    r.listCut = true;
  }
  return r;
}

/* Укладываем запись так, как её потом проще всего достать: крупные тексты —
   сжатыми, а открытые записи упаковки — как есть. */
async function settle(r) {
  const weight = String(r.text || '').length + String(r.html || '').length +
    String(r.entryText || '').length;
  if (weight >= ZIP_AT) {
    const zt = r.text ? await packStr(r.text) : null;
    const zh = r.html ? await packStr(r.html) : null;
    const ze = r.entryText ? await packStr(r.entryText) : null;
    if (zt || zh || ze) {
      r.packed = true;
      r.ztext = zt; r.zhtml = zh; r.zent = ze;
      r.text = ''; r.html = ''; r.entryText = '';
      r.full = true;
    }
  }
  return r;
}

/* Положить припомненное: в память страницы и в постоянное хранилище.
   Открытые ранее записи упаковки при этом не теряются. */
function addBytes(all, nm, bytes) {
  const cur = Object.assign({}, all || {});
  if (!nm || !bytes || !bytes.length || bytes.length > ARC_ONE) return cur;
  const names = Object.keys(cur);
  if (!cur[nm] && names.length >= ARC_MAX) return cur;
  let sum = 0;
  for (const x of names) sum += (cur[x] && cur[x].length) || 0;
  if (sum + (cur[nm] ? 0 : bytes.length) > ARC_SUM) return cur;
  cur[nm] = bytes;
  return cur;
}

export async function pvPut(key, rec) {
  const k = pvKeyIn(key);
  if (!k || !rec || !rec.mode) return;
  let r = fit(Object.assign({ key: k, at: Date.now() }, rec));
  if (!r.bytes) {
    const prev = MEM.get(k) || await idbGet(k);
    if (prev && prev.bytes) r.bytes = prev.bytes;
  }
  if (r.mode === 'archive' && PEND.has(k)) {
    let all = r.bytes || {};
    for (const nm of Object.keys(PEND.get(k))) all = addBytes(all, nm, PEND.get(k)[nm]);
    r.bytes = all;
    PEND.delete(k);
  }
  memPut(k, r);
  const out = await settle(Object.assign({}, r));
  await withStore('readwrite', (store, done) => {
    const put = store.put(out);
    put.onsuccess = () => done(r);
    /* Свои пределы разрастанию: лишние записи убираем по времени. */
    const all = store.getAllKeys();
    all.onsuccess = () => {
      const keys = all.result || [];
      if (keys.length <= KEEP_MAX) return;
      const extra = keys.length - KEEP_MAX;
      const scan = store.openCursor();
      let seen = 0;
      scan.onsuccess = () => {
        const cur = scan.result;
        if (!cur || seen >= extra) return;
        seen += 1;
        try { cur.delete(); } catch (e) { /* необязательно */ }
        cur.continue();
      };
    };
  });
}

/* Запомнить открытую запись упаковки: в следующий раз она откроется сразу,
   без новой загрузки. Крупные и сверхпереполняющие — не помним. */
export async function pvArcAdd(key, nm, bytes) {
  const k = pvKeyIn(key);
  const n = String(nm || '');
  if (!k || !n || !bytes || !bytes.length) return;
  if (bytes.length > ARC_ONE) return;
  const rec = await pvGet(key);
  if (!rec || rec.mode !== 'archive') {
    /* Запись архива ещё не легла в историю — придержим до неё. */
    const pend = PEND.get(k) || {};
    pend[n] = bytes;
    PEND.set(k, pend);
    return;
  }
  rec.bytes = addBytes(rec.bytes, n, bytes);
  await pvPut(key, rec);
}

export function pvDrop(key) {
  const k = pvKeyIn(key);
  MEM.delete(k);
  withStore('readwrite', (store) => { try { store.delete(k); } catch (e) { /* необязательно */ } });
}

export async function pvWipe() {
  MEM.clear();
  /* Убираем только своё: история беседы не должна стирать историю облака. */
  await withStore('readwrite', (store) => {
    try {
      const scan = store.openCursor();
      scan.onsuccess = () => {
        const cur = scan.result;
        if (!cur) return;
        if (pvHasScope(cur.key)) { try { cur.delete(); } catch (e) { /* пропустим */ } }
        cur.continue();
      };
    } catch (e) { /* пропустим */ }
  });
}

/* Сколько сейчас в постоянном хранилище — для панели разработчика. */
export async function pvCount() {
  const got = await withStore('readonly', (store, done) => {
    const rq = store.count();
    rq.onsuccess = () => done(rq.result || 0);
  });
  return got == null ? -1 : got;
}

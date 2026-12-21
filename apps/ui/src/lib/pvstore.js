/* ============================================================
   Припомненное содержимое файлов.

   Открытый файл помним содержимым, чтобы, вернувшись к нему (из истории или
   просто открыв ещё раз), показать его сразу и не спрашивать службу заново.

   Две ступени, как это принято в браузерных приложениях:
   1) быстрая память самой страницы (живёт до перезагрузки) — ей достаётся
      всё, что сейчас открыто;
   2) постоянное хранилище браузера (IndexedDB) — переживает перезагрузку и
      закрытие страницы, в отличие от обычных настроек-строк.

   Что кладём: мелкие тексты и документы целиком; крупные — только первые
   строки (их видно в истории, а сам файл читается заново); у упаковок —
   перечень записей (сам архив не тянем). Картинки, звук и видео содержимым
   не помним: их адреса коротко живут, зато у записи в истории есть снимок.

   Хранилище не даёт разрастись: не больше KEEP_MAX записей, старые уходят,
   а слишком крупная запись ложится урезанной. Любая ошибка хранилища
   (места нет, закрыто правилом) просто означает «не помним» — открытие
   файла от этого не ломается.
   ============================================================ */

const DB_NAME = 'oblako-pv';
const DB_STORE = 'pv';
const MEM_MAX = 24;        /* сколько записей держим в памяти страницы */
const KEEP_MAX = 40;       /* сколько записей держим в постоянном хранилище */
const FULL_MAX = 400000;   /* знаков: больше — содержимое целиком не кладём */
const LIST_MAX = 300;      /* сколько записей перечня упаковки кладём */

const MEM = new Map();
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

function memPut(key, rec) {
  MEM.delete(key);
  MEM.set(key, rec);
  while (MEM.size > MEM_MAX) MEM.delete(MEM.keys().next().value);
}

/* Быстрая проверка памяти страницы — без ожидания хранилища. */
export function pvMemoGet(key) {
  const k = String(key || '');
  return k ? (MEM.get(k) || null) : null;
}

/* Достать припомненное: сначала память страницы, потом постоянное хранилище. */
export async function pvGet(key) {
  const k = String(key || '');
  if (!k) return null;
  const inMem = MEM.get(k);
  if (inMem) return inMem;
  const got = await withStore('readonly', (store, done) => {
    const rq = store.get(k);
    rq.onsuccess = () => { const v = (rq.result && !rq.result.dropped) ? rq.result : null; done(v); };
  });
  if (got) memPut(k, got);
  return got || null;
}

/* Как запись ляжет в хранилище: крупное содержимое отбрасываем,
   оставляя строки для показа и адрес для повторного открытия. */
function fit(rec) {
  const r = Object.assign({}, rec);
  const weight = String(r.text || '').length + String(r.html || '').length +
    String(r.entryText || '').length;
  if (weight > FULL_MAX) {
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

/* Положить припомненное: в память страницы и в постоянное хранилище. */
export async function pvPut(key, rec) {
  const k = String(key || '');
  if (!k || !rec || !rec.mode) return;
  const r = fit(Object.assign({ key: k, at: Date.now() }, rec));
  memPut(k, r);
  await withStore('readwrite', (store, done) => {
    const put = store.put(r);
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

export function pvDrop(key) {
  const k = String(key || '');
  MEM.delete(k);
  withStore('readwrite', (store) => { try { store.delete(k); } catch (e) { /* необязательно */ } });
}

export async function pvWipe() {
  MEM.clear();
  await withStore('readwrite', (store) => { try { store.clear(); } catch (e) { /* необязательно */ } });
}

/* Сколько сейчас в постоянном хранилище — для панели разработчика. */
export async function pvCount() {
  const got = await withStore('readonly', (store, done) => {
    const rq = store.count();
    rq.onsuccess = () => done(rq.result || 0);
  });
  return got == null ? -1 : got;
}

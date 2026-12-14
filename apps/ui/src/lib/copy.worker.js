/* ВНИМАНИЕ: МЁРТВЫЙ КОД.
   Этот файл нигде не подключён в текущем клиенте (нет ни одного импорта),
   и в сборку он не попадает. Оставлен как заготовка прежней (до перехода на
   SvelteKit) архитектуры — возможность «копия беседы на устройстве».
   Перед использованием сверить с текущим клиентом. */
/* ============================================================
   Копия беседы на устройстве — в отдельном потоке.

   Копия складывается из строк показа: их надо скопировать, облегчить старшие,
   посчитать объём, отсечь незакрытый ответ и записать всё это на устройство.
   Всё это — счёт над строками, а не показ, и на длинной беседе он занимал
   поток отображения: лента подлагивала, особенно когда рядом с прокруткой
   подъезжала очередная порция старых сообщений.

   Здесь копия живёт целиком. Главный поток присылает только изменившиеся
   строки (и только в облегчённом виде там, где копия хранит основу) и
   спрашивает, что показать дальше: ни облегчения строк, ни подсчёта объёма,
   ни записи на устройство в потоке отображения больше нет.
   ============================================================ */
import { copyRow, slimCopyRow, finishedRow, printRow, keyRow, trimRows, rowBytes, COPY_ROWS, COPY_BYTES, COPY_FULL_ROWS, SHOW_SNAP } from './copyrows.js';

const CACHE = 'oblako-chats-v2';
const KEEP = 30;                       /* сколько бесед держим на устройстве */
const SES_KEEP = 1;                    /* в памяти держим только КЭКРАН открытой беседы */
const TTL = 7 * 24 * 3600 * 1000;      /* старше этого копия не нужна */
const SAVE_GAP = 2500;                 /* запись на устройство — не чаще */

/* Состояние по беседам. screen — то, что сейчас на экране: по нему главный
   поток присылает правки. Старший запас в памяти НЕ держим: он лежит только
   на устройстве и поднимается оттуда, когда нужен. */
const sessions = new Map();
/* Строки, которые уже облегчены: повторно их не пересобираем — иначе на
   каждой записи копии объём считался бы заново. */
const slimmed = new WeakSet();

function keyOf(id) {
  return location.origin + '/chat-copy/' + encodeURIComponent(String(id));
}

function fresh(chatId) {
  const ses = {
    chatId: chatId, older: [], screen: [], byPrint: new Map(), hand: new Set(),
    cursor: 0, page: 1, hasMore: true, title: '', at: 0, saveT: null, loaded: false
  };
  hold(ses);
  return ses;
}

/* Копию беседы держим в памяти, пока в неё заходят: открыли другую беседу —
   прежняя не пропадает, иначе запас старших строк терялся бы при каждом
   переключении и копия на устройстве переписывалась бы одним экраном. */
function hold(ses) {
  sessions.delete(ses.chatId);
  sessions.set(ses.chatId, ses);
  while (sessions.size > SES_KEEP) sessions.delete(sessions.keys().next().value);
}

/* Старшие строки копии — всё, что на устройстве лежит ВЫШЕ первой строки,
   которая уже стоит на экране. Отданные (но ещё не вернувшиеся на экран)
   строки тоже не отдаём второй раз. В памяти запас не держим. */
function olderOf(stored, screen, hand) {
  const onScreen = new Set(closed(screen).map(keyRow).filter((k) => !!k));
  let cut = stored.length;
  for (let i = 0; i < stored.length; i++) {
    const k = keyRow(stored[i]);
    if (k && onScreen.has(k)) { cut = i; break; }
  }
  const kept = stored.slice(0, cut);
  if (!hand || !hand.size) return kept;
  return kept.filter((m) => { const k = keyRow(m); return !k || !hand.has(k); });
}

function ready(chatId) {
  /* Строка в том виде, в каком она идёт в копию. Одну и ту же строку
     показа берём один раз: главный поток уже прислал её облегчённой там,
     где это нужно, а повторная сборка — лишний счёт. */
  return (m) => {
    const k = printRow(m);
    const ses = sessions.get(chatId);
    const hit = ses && ses.byPrint.get(k);
    if (hit) return hit;
    const out = copyRow(m);
    if (ses) { ses.byPrint.set(k, out); if (ses.byPrint.size > 3000) ses.byPrint.clear(); }
    return out;
  };
}

/* Закрытая часть показа: недописанный ответ в копию не идёт. */
function closed(rows) {
  let end = rows.length;
  while (end > 0 && !finishedRow(rows[end - 1])) end--;
  return rows.slice(0, end);
}

/* То, что лежит на устройстве: старшие строки плюс закрытая часть показа,
   облегчённая у всего, кроме самых свежих. */
function view(ses) {
  const all = ses.older.concat(closed(ses.screen));
  /* Двойников не держим: одна и та же строка может попасть и в запас, и в
     показ. Оставляем самую свежую её версию. */
  const seen = new Set();
  const uniq = [];
  for (let i = all.length - 1; i >= 0; i--) {
    const k = keyRow(all[i]);
    if (k && seen.has(k)) continue;
    if (k) seen.add(k);
    uniq.push(all[i]);
  }
  uniq.reverse();
  let arr = uniq.length > COPY_ROWS ? uniq.slice(-COPY_ROWS) : uniq;
  arr = arr.map((m, i, a) => {
    if (i >= a.length - COPY_FULL_ROWS) return m;
    if (slimmed.has(m)) return m;
    const s = slimCopyRow(m);
    slimmed.add(s);
    return s;
  });
  return trimRows(arr, COPY_ROWS, COPY_BYTES);
}

function firstUserOf(rows) {
  for (const m of (rows || [])) if (m && m.role === 'user' && m.text) return String(m.text).slice(0, 120);
  return '';
}

function bytesOf(rows) {
  let total = 0;
  for (const m of (rows || [])) total += rowBytes(m);
  return total;
}

async function readCopy(chatId) {
  if (typeof caches === 'undefined' || !caches.open) return null;
  try {
    const box = await caches.open(CACHE);
    const hit = await box.match(keyOf(chatId));
    if (!hit) return null;
    const data = await hit.json();
    if (!data || !data.msgs || !data.msgs.length) return null;
    if (data.savedAt && (Date.now() - data.savedAt) > TTL) { await box.delete(keyOf(chatId)); return null; }
    return data;
  } catch (e) { return null; }
}

async function writeNow(ses) {
  ses.saveT = null;
  if (!ses.chatId) return;
  if (typeof caches === 'undefined' || !caches.open) return;
  /* Строки не храним в памяти: перед записью собираем их заново — старшие
     берём с устройства, на экране — из зеркала показа. Собираем, записываем
     и сразу отпускаем. */
  const rec = await readCopy(ses.chatId);
  ses.older = olderOf((rec && rec.msgs) || [], ses.screen, ses.hand);
  const rows = view(ses);
  ses.older = [];
  if (!rows.length) return;
  const body = JSON.stringify({
    title: ses.title || '', at: Number(ses.at || 0), msgs: rows, savedAt: Date.now(),
    cursor: Number(ses.cursor || 0), page: Number(ses.page || 0) || 1, hasMore: ses.hasMore !== false
  });
  try {
    const box = await caches.open(CACHE);
    await box.put(keyOf(ses.chatId), new Response(body, { headers: { 'Content-Type': 'application/json; charset=utf-8' } }));
    const keys = await box.keys();
    if (keys.length > KEEP) {
      const infos = [];
      for (const k of keys) {
        let t = 0;
        try { const r = await box.match(k); const d = r ? await r.json() : null; t = (d && d.savedAt) || 0; } catch (e) { t = 0; }
        infos.push({ k: k, t: t });
      }
      infos.sort((a, b) => a.t - b.t);
      for (let i = 0; i + KEEP < infos.length; i++) await box.delete(infos[i].k);
    }
  } catch (e) { /* копия — не обязательное: не записалось, значит в другой раз */ }
}

function later(ses) {
  if (ses.saveT) return;
  ses.saveT = setTimeout(() => { ses.saveT = null; writeNow(ses); }, SAVE_GAP);
}

async function openCopy(chatId, showN) {
  const want = Number(showN) || SHOW_SNAP;
  let ses = sessions.get(chatId);
  if (!ses) ses = fresh(chatId); else hold(ses);
  const rec = await readCopy(chatId);
  if (!ses.loaded) {
    ses.cursor = (rec && rec.cursor) || 0;
    ses.page = (rec && rec.page) || 1;
    ses.hasMore = !rec || rec.hasMore !== false;
    ses.title = (rec && rec.title) || '';
    ses.at = (rec && rec.at) || 0;
    ses.loaded = true;
  }
  /* Запас поднимаем с устройства — в памяти его не держим. */
  ses.older = olderOf((rec && rec.msgs) || [], ses.screen, ses.hand);
  const rows = view(ses);
  ses.older = [];
  /* Показываем всегда ровно одну порцию. */
  const n = rows.length;
  const shownN = Math.min(n, want);
  return {
    shown: rows.slice(n - shownN), count: n, olderN: n - shownN,
    cursor: ses.cursor, page: ses.page, hasMore: ses.hasMore,
    title: ses.title, at: ses.at, kb: Math.round(bytesOf(rows) / 1024),
    firstUser: firstUserOf(rows)
  };
}

async function pushCopy(d) {
  let ses = sessions.get(d.chatId);
  let askFull = false;
  if (!ses) {
    /* Копии этой беседы в памяти нет — заводим её и просим прислать экран
       целиком: иначе правка легла бы мимо. */
    ses = fresh(d.chatId);
    askFull = true;
  } else {
    hold(ses);
  }
  if (!ses.hand) ses.hand = new Set();
  const take = ready(d.chatId);
  const from = Math.max(0, Math.min(Number(d.from || 0) || 0, ses.screen.length));
  const drop = Math.max(0, Math.min(Number(d.oldLen || 0) || 0, ses.screen.length - from));
  const freshRows = (d.rows || []).map(take);
  ses.screen = ses.screen.slice(0, from).concat(freshRows, ses.screen.slice(from + drop));
  if (d.title) ses.title = d.title;
  if (d.at) ses.at = Number(d.at) || 0;
  ses.cursor = Number(d.cursor || 0);
  ses.page = Number(d.page || 0) || 1;
  ses.hasMore = d.hasMore !== false;
  /* Старший запас читаем с устройства и в памяти не держим: он живёт только
     там. Строки, уже стоящие на экране, в запас не идут. */
  const rec = await readCopy(d.chatId);
  ses.older = olderOf((rec && rec.msgs) || [], ses.screen, ses.hand);
  const rows = view(ses);
  ses.older = [];
  /* Отданные строки, которые уже вернулись на экран, больше не придерживаем. */
  if (ses.hand.size) {
    const onScreen = new Set(closed(ses.screen).map(keyRow).filter((k) => !!k));
    for (const k of Array.from(ses.hand)) if (onScreen.has(k)) ses.hand.delete(k);
  }
  /* Строк в памяти не держим: запись соберёт их заново с устройства. */
  later(ses);  return { count: rows.length, olderN: rows.length - closed(ses.screen).length, kb: Math.round(bytesOf(rows) / 1024), firstUser: firstUserOf(rows), needFull: askFull };
}

async function takeOlder(chatId, n) {
  const ses = sessions.get(chatId);
  if (!ses) return { rows: [], olderN: 0, count: 0 };
  if (!ses.hand) ses.hand = new Set();
  /* Запас — на устройстве: поднимаем его оттуда и сразу отпускаем. */
  const rec = await readCopy(chatId);
  const stored = (rec && rec.msgs) || [];
  const stock = olderOf(stored, ses.screen, ses.hand);
  if (!stock.length) return { rows: [], olderN: 0, count: stored.length };
  const want = Math.max(1, Number(n || 10));
  const take = stock.slice(-want);
  /* Отданные помечаем: пока главный поток не пришлёт их назад как часть
     показа, второй раз те же строки не отдаём. */
  for (const m of take) { const k = keyRow(m); if (k) ses.hand.add(k); }
  return { rows: take, olderN: stock.length - take.length, count: stored.length, kb: Math.round(bytesOf(stored) / 1024) };
}

async function info(chatId) {
  let copies = -1;
  try {
    if (typeof caches !== 'undefined' && caches.open) copies = (await (await caches.open(CACHE)).keys()).length;
  } catch (e) { copies = -1; }
  /* Сколько строк лежит в копии этой беседы — спрашиваем устройство, а не
     память: в памяти копия не живёт. */
  const rec = chatId ? await readCopy(chatId) : null;
  const rows = (rec && rec.msgs) || [];
  return {
    copies: copies,
    rows: rows.length,
    olderN: 0,
    kb: Math.round(bytesOf(rows) / 1024)
  };
}

async function drop(chatId) {
  const ses = sessions.get(chatId);
  if (ses && ses.saveT) clearTimeout(ses.saveT);
  sessions.delete(chatId);
  try {
    if (typeof caches !== 'undefined' && caches.open) await (await caches.open(CACHE)).delete(keyOf(chatId));
  } catch (e) { /* нечего отпускать */ }
}

self.onmessage = async (ev) => {
  const d = (ev && ev.data) || {};
  const id = d.id;
  try {
    let res = null;
    if (d.t === 'open') res = await openCopy(d.chatId, d.showN);
    else if (d.t === 'push') res = await pushCopy(d);
    else if (d.t === 'older') res = await takeOlder(d.chatId, d.n);
    else if (d.t === 'info') res = await info(d.chatId);
    else if (d.t === 'drop') { await drop(d.chatId); res = { ok: true }; }
    self.postMessage({ id: id, ok: true, res: res });
  } catch (e) {
    self.postMessage({ id: id, ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};

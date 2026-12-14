/* ВНИМАНИЕ: МЁРТВЫЙ КОД.
   Этот файл нигде не подключён в текущем клиенте (нет ни одного импорта),
   и в сборку он не попадает. Оставлен как заготовка прежней (до перехода на
   SvelteKit) архитектуры — возможность «копия беседы на устройстве».
   Перед использованием сверить с текущим клиентом. */
/* ============================================================
   Поручения потоку копии.

   Главный поток больше не готовит копию беседы сам: он присылает потоку
   только изменившиеся строки показа и спрашивает, что показать дальше.
   Здесь — короткий мост между ними.

   Строки показа тяжелее самих данных в сотни раз: в одной строке лежат и
   лента шагов, и части ответа, и картинки. Везти такую строку в поток —
   значит снова занимать показ счётом: у нас это занимало 81–85 мс на каждую
   присылку, целыми рывками. Поэтому строки сравниваем по отпечатку (это
   дёшево), а тяжёлое уходит в поток только там, где копия его правда
   хранит; остальное едет основой.

   Если отдельный поток не завёлся или отказал, отсюда честно говорим «нет»:
   вызывающий ведёт копию прежним порядком, в главном потоке.
   ============================================================ */
import { printRow, lightRow, finishedRow, COPY_FULL_ROWS } from './copyrows.js';

let w = null;
let off = false;
let seq = 0;
const waits = new Map();      /* поручение -> ожидающий */
const state = new Map();      /* беседа -> что в копии: строки, старшие, объём */
const sent = new Map();       /* беседа -> что уже лежит в потоке */
const pending = new Map();    /* беседа -> что ещё не отправлено потоку */
let onStateCb = null;

function bump(chatId, res) {
  if (!chatId || !res) return;
  const cur = state.get(chatId) || {};
  const next = Object.assign({}, cur);
  ['olderN', 'count', 'kb'].forEach((k) => { if (res[k] !== undefined) next[k] = res[k]; });
  if (res.firstUser) next.firstUser = res.firstUser;
  state.set(chatId, next);
  if (onStateCb) { try { onStateCb(chatId); } catch (e) { /* необязательно */ } }
}

function ensure() {
  if (off) return null;
  if (w) return w;
  try {
    w = new Worker(new URL('./copy.worker.js', import.meta.url), { type: 'module' });
  } catch (e) { off = true; w = null; return null; }
  w.onmessage = (ev) => {
    const d = (ev && ev.data) || {};
    const wait = waits.get(d.id);
    if (!wait) return;
    waits.delete(d.id);
    clearTimeout(wait.t);
    if (d.ok && d.res) {
      bump(wait.chatId, d.res);
      /* Поток поднял копию с устройства и просит прислать экран целиком: без
         этого правки легли бы мимо. */
      if (d.res.needFull) sent.delete(wait.chatId);
    }
    if (!d.ok) off = true;              /* поток отказал: дальше ведём как раньше */
    wait.done(d.ok ? d.res : null);
  };
  w.onerror = () => { off = true; w = null; };
  return w;
}

function ask(msg, chatId, ms) {
  const ww = ensure();
  if (!ww) return Promise.resolve(null);
  const id = ++seq;
  return new Promise((done) => {
    const t = setTimeout(() => { waits.delete(id); done(null); }, ms || 4000);
    waits.set(id, { done: done, t: t, chatId: chatId });
    try { ww.postMessage(Object.assign({ id: id }, msg)); }
    catch (e) { waits.delete(id); clearTimeout(t); off = true; done(null); }
  });
}

/* Отдельный поток копии в работе? Нет — значит копию ведёт главный поток. */
export function copyThreadReady() { return !off; }

/* Что сейчас лежит в копии этой беседы. */
export function copyState(chatId) {
  return state.get(chatId) || null;
}

/* Сколько старших строк ещё ждёт в копии. */
export function copyOlderLeft(chatId) {
  const s = state.get(chatId);
  return s && s.olderN ? s.olderN : 0;
}

/* Поток копии сообщил новое — об этом стоит сказать тому, кто показывает. */
export function onState(cb) { onStateCb = cb; }

/* Открыть беседу: что показать сразу и сколько старшего ждёт в запасе.
   showN — сколько строк показать сразу (одна порция беседы по умолчанию). */
export async function copyOpen(chatId, showN) {
  if (!chatId) return null;
  sent.delete(chatId);        /* экран соберётся заново: прежние отпечатки не годятся */
  return await ask({ t: 'open', chatId: chatId, showN: Number(showN) || 0 }, chatId, 4000);
}

/* Что изменилось с прошлой присылки. Сравниваем отпечатки — сами строки
   тяжелее в сотни раз. Ищем общее начало и общий конец, а разницу между
   ними и везём: обычно это одна-две строки, а не весь экран. */
function patchOf(chatId, rows) {
  const now = rows.map(printRow);
  const was = sent.get(chatId);
  const old = was ? was.prints : [];
  const n = Math.min(old.length, now.length);
  let from = 0;
  while (from < n && old[from] === now[from]) from++;
  let eo = old.length, en = now.length;
  while (eo > from && en > from && old[eo - 1] === now[en - 1]) { eo--; en--; }
  /* Тяжёлые поля везём только для свежих закрытых строк: копия хранит их
     целиком. Старшие и недописанные едут основой — в копию они и так идут
     без ленты шагов. */
  const full = rows.length - COPY_FULL_ROWS;
  const part = [];
  for (let i = from; i < en; i++) {
    const m = rows[i];
    part.push((i >= full && finishedRow(m)) ? m : lightRow(m));
  }
  return { from: from, oldLen: eo - from, rows: part, prints: now };
}

export function copyPush(chatId, rows, meta) {
  if (off || !chatId || !rows || !rows.length) return;
  const prev = pending.get(chatId);
  const item = { rows: rows.slice(), meta: meta || {} };
  item.t = prev ? prev.t : setTimeout(() => flush(chatId), 350);
  pending.set(chatId, item);
}

function flush(chatId) {
  const it = pending.get(chatId);
  pending.delete(chatId);
  if (!it || off) return;
  const p = patchOf(chatId, it.rows);
  sent.set(chatId, { prints: p.prints, rows: it.rows });
  if (!p.rows.length && !p.oldLen) return;
  ask(Object.assign({ t: 'push', chatId: chatId, from: p.from, oldLen: p.oldLen, rows: p.rows }, it.meta), chatId, 8000);
}

/* Подать следующую порцию старших строк из запаса копии. */
export async function copyTakeOlder(chatId, n) {
  const r = await ask({ t: 'older', chatId: chatId, n: n }, chatId, 4000);
  return r && r.rows ? r.rows : null;
}

/* Сколько всего лежит в копиях на устройстве и что — в этой. */
export async function copyInfo(chatId) {
  return await ask({ t: 'info', chatId: chatId || '' }, chatId || '', 6000);
}

/* Беседу убрали — убираем и её копию. */
export function copyDrop(chatId) {
  if (!chatId) return;
  state.delete(chatId);
  sent.delete(chatId);
  pending.delete(chatId);
  ask({ t: 'drop', chatId: chatId }, chatId, 2000);
}

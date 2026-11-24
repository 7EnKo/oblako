/* ============================================================
   Небольшое хранилище диалогов в самом браузере.
   Всё лежит только у вас на устройстве: никуда не отправляется,
   кроме самого сервиса, с которым идёт беседа.
   ============================================================ */

import { writable } from 'svelte/store';
import { acctTag } from './accounts.js';

/* Записи браузера ведём отдельно для каждого аккаунта: иначе переписка
   и снимки файлов одного аккаунта показывались бы в другом. */
const tag = () => '.' + acctTag();

/* Список бесед для левой панели. Заполняет страница ИИ-агента,
   показывает — общая рамка приложения. */
export const chatNav = writable(null);

/* Строка «Мои сообщения» в левой панели: показать/скрыть список и число сообщений. */
export const msgNav = writable(null);

/* Пометка версии в именах ключей. Записи, оставшиеся от прежних сборок,
   не подхватываются: иначе неполный разбор ответов «прилипал» и файлы
   у части сообщений пропадали навсегда. Новая версия собирает всё заново. */
function KEY() { return 'cloud.ai.dialogs.v2' + tag(); }
const MAX_DIALOGS = 20;
const BLOCK_KEEP = 14;   /* у скольких последних сообщений держим слепок файлов */

/* Слепок файлов ответа в самом сжатом виде. Он нужен, чтобы картинки,
   записи и проигрыватели появлялись сразу вместе с сообщением, а не
   подтягивались позже — из-за этого чат «трясло» при загрузке. */
const FILE_KEYS = ['doc_id', 'url', 'preview', 'raw', 'filename', 'title', 'doc_name',
  'size', 'ctime', 'file_type', 'file_type_ext', 'ext', 'content_type', 'to_type'];

function slimFile(f) {
  const out = {};
  if (!f) return out;
  FILE_KEYS.forEach((k) => { if (f[k] !== undefined && f[k] !== null && f[k] !== '') out[k] = f[k]; });
  return out;
}

export function slimBlocks(blocks) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  blocks.slice(0, 8).forEach((b) => {
    if (!b) return;
    const files = ((b.files || []).slice(0, 40)).map(slimFile).filter((f) => f.doc_id || f.url || f.filename);
    if (files.length) out.push({ media: b.media || 'file', files: files });
  });
  return out;
}

/* Что храним: список бесед, в каждой — короткое название и сообщения. */
export function loadDialogs() {
  try {
    const raw = localStorage.getItem(KEY());
    if (!raw) return [];
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return [];
    return list.filter((d) => d && typeof d.id === 'string' && Array.isArray(d.msgs));
  } catch (e) {
    return [];
  }
}

export function saveDialogs(list) {
  try {
    const slim = (list || []).slice(0, MAX_DIALOGS).map((d) => ({
      id: d.id,
      chatId: d.chatId || '',
      title: d.title || 'Без названия',
      at: d.at || Date.now(),
      /* Место листания и число своих сообщений держим вместе с беседой:
         иначе при возврате это считается и запрашивается заново. */
      histPage: d.histPage || 1,
      histHasMore: !!d.histHasMore,
      histCreate: d.histCreate || 0,
      myTotal: d.myTotal || 0,
      /* Незаконченный ответ: его вопрос и номера. По ним после перезагрузки
         возвращаемся к тому же ответу и продолжаем его показывать. */
      inflight: d.inflight ? {
        text: String(d.inflight.text || '').slice(0, 4000),
        at: d.inflight.at || 0,
        ids: {
          chatId: (d.inflight.ids && d.inflight.ids.chatId) || '',
          queryId: (d.inflight.ids && d.inflight.ids.queryId) || '',
          messageId: (d.inflight.ids && d.inflight.ids.messageId) || ''
        },
        /* Приложенные файлы и черновик незаконченного ответа тоже переживают
           перезагрузку: иначе после неё на месте ответа были бы пустые точки,
           а вложения к вопросу пропадали. */
        atts: (d.inflight.atts || []).slice(0, 10),
        draft: d.inflight.draft ? {
          text: String(d.inflight.draft.text || '').slice(0, 20000),
          steps: d.inflight.draft.steps || null
        } : null
      } : null,
      /* Сохраняем и вложения, и ссылку на готовый ответ: иначе после
         перезагрузки страницы файлы у своих сообщений пропадали. */
      msgs: (d.msgs || []).map((m, i, arr) => ({
        role: m.role,
        text: String(m.text || '').slice(0, 6000),
        status: m.status === 'loading' ? 'stopped' : m.status,
        asset: m.asset || '',
        messageId: m.messageId || '',
        queryId: m.queryId || '',
        docModify: !!m.docModify,
        meituModify: !!m.meituModify,
        attachments: m.attachments || [],
        /* Лента шагов живёт вместе со сообщением (в сжатом виде). */
        steps: m.steps || null,
        /* Слепок файлов держим только у свежих сообщений: так память
           браузера не распухает на длинных беседах. */
        blocks: i >= arr.length - BLOCK_KEEP ? slimBlocks(m.blocks) : []
      }))
    }));
    localStorage.setItem(KEY(), JSON.stringify(slim));
  } catch (e) { /* если места нет — просто работаем без истории */ }
}

/* Помним, какую беседу читали последней: при возврате на страницу
   открываем её, а не первую попавшуюся. */
function LKEY() { return 'cloud.ai.last.v2' + tag(); }

export function loadLast() {
  try {
    const raw = localStorage.getItem(LKEY());
    const v = raw ? JSON.parse(raw) : null;
    return v && typeof v === 'object' ? v : null;
  } catch (e) {
    return null;
  }
}

export function saveLast(id) {
  try { localStorage.setItem(LKEY(), JSON.stringify({ id: String(id || ''), at: Date.now() })); } catch (e) {}
}

/* ---------- память о загруженной переписке ---------- */
/* Пометку версии подняли: в прежних копиях лента шагов лежала одним
   сплошным блоком, а теперь размышления делятся по моим фразам. Старые
   копии не читаем, поэтому разделение подхватится при первой же загрузке. */
function HKEY() { return 'cloud.ai.hist.v5' + tag(); }
function AKEY() { return 'cloud.ai.answers.v5' + tag(); }
const HMAX = 8;
const AMAX = 120;

function readMap(key) {
  try { const raw = localStorage.getItem(key); const m = raw ? JSON.parse(raw) : {}; return m && typeof m === 'object' ? m : {}; }
  catch (e) { return {}; }
}
function writeMap(key, map) {
  try { localStorage.setItem(key, JSON.stringify(map)); } catch (e) { /* места нет — работаем без памяти */ }
}

/* Что уже загружали из беседы в аккаунте. */
export function loadHist(chatId) {
  if (!chatId) return null;
  const m = readMap(HKEY());
  const v = m[chatId];
  if (!v || !Array.isArray(v.list) || !v.list.length) return null;
  if (Date.now() - (v.at || 0) > 30 * 24 * 3600 * 1000) return null;
  return v;
}

export function saveHist(chatId, obj) {
  if (!chatId || !obj) return;
  const m = readMap(HKEY());
  const list = (obj.list || []).map((x) => Object.assign({}, x, { blocks: slimBlocks(x.blocks) }));
  m[chatId] = Object.assign({}, obj, { list: list, at: Date.now() });
  Object.keys(m).sort((a, b) => (m[b].at || 0) - (m[a].at || 0)).slice(HMAX).forEach((k) => delete m[k]);
  writeMap(HKEY(), m);
}

export function clearHist() {
  try { localStorage.removeItem(HKEY()); localStorage.removeItem(AKEY()); } catch (e) {}
}

/* Разобранные ответы: чтобы текст и вложения не собирать заново.
   Пустой разбор за готовый не считаем: он мог получиться, пока служба
   ещё дописывала ответ, — такой ответ читаем заново. */
export function loadAnswer(url) {
  if (!url) return null;
  const m = readMap(AKEY());
  const v = m[url];
  if (!v || typeof v !== 'object') return null;
  const hasText = !!String(v.text || '').trim();
  const hasBlocks = !!(v.blocks && v.blocks.length);
  return (hasText || hasBlocks) ? v : null;
}

export function saveAnswer(url, val) {
  if (!url || !val) return;
  const hasText = !!String(val.text || '').trim();
  const hasBlocks = !!(val.blocks && val.blocks.length);
  /* Пустое не запоминаем совсем: иначе пустота останется насовсем. */
  if (!hasText && !hasBlocks) return;
  const m = readMap(AKEY());
  m[url] = Object.assign({ text: String(val.text || '').slice(0, 8000), blocks: val.blocks || [] }, { at: Date.now() });
  Object.keys(m).sort((a, b) => (m[b].at || 0) - (m[a].at || 0)).slice(AMAX).forEach((k) => delete m[k]);
  writeMap(AKEY(), m);
}

/* ---------- незаконченный ответ помним отдельно ---------- */
/* Беседы, пришедшие из списка аккаунта, в обычный слепок не пишутся — иначе они
   бы двоились в списке. Из-за этого запись о начатом ответе терялась, и на первом же
   обновлении страницы было видно прежнее содержимое, а не начатый ответ. */
function PKEY() { return 'cloud.ai.pending.v1' + tag(); }
const PMAX = 6;

/* Запись о начатом ответе: вопрос, номера и уже показанная часть ответа. */
function slimPending(rec, chatId) {
  return {
    text: String(rec.text || '').slice(0, 2000),
    at: rec.at || Date.now(),
    ids: {
      chatId: chatId,
      queryId: (rec.ids && rec.ids.queryId) || '',
      messageId: (rec.ids && rec.ids.messageId) || ''
    },
    atts: (rec.atts || []).slice(0, 6),
    draft: rec.draft ? { text: String(rec.draft.text || '').slice(0, 20000), steps: rec.draft.steps || null } : null
  };
}

export function loadPending(chatId) {
  if (!chatId) return null;
  const m = readMap(PKEY());
  const v = m[chatId];
  if (!v || typeof v !== 'object') return null;
  /* Записи, которые пролежали полдня, уже не нужны. */
  if (Date.now() - (v.at || 0) > 12 * 3600 * 1000) return null;
  return v;
}

export function savePending(chatId, rec) {
  if (!chatId || !rec) return;
  const m = readMap(PKEY());
  m[chatId] = slimPending(rec, chatId);
  Object.keys(m).sort((a, b) => (m[b].at || 0) - (m[a].at || 0)).slice(PMAX).forEach((k) => delete m[k]);
  writeMap(PKEY(), m);
}

export function clearPending(chatId) {
  if (!chatId) return;
  const m = readMap(PKEY());
  if (!m[chatId]) return;
  delete m[chatId];
  writeMap(PKEY(), m);
}

export function clearDialogs() {
  try { localStorage.removeItem(KEY()); localStorage.removeItem(LKEY()); } catch (e) {}
}

/* Разовое приведение записей прежних сборок к нынешнему виду.
   Список бесед переносим, чтобы он не пропал, а старые записи о переписке
   и разборах ответов убираем: они собирались неполно — как раз из-за них
   файлы у части сообщений пропадали. Новые собираются заново и целиком. */
export function migrateOld() {
  try {
    const raw = localStorage.getItem('cloud.ai.dialogs.v1');
    if (raw && !localStorage.getItem(KEY())) {
      const list = JSON.parse(raw);
      if (Array.isArray(list) && list.length) {
        const moved = list.filter((d) => d && typeof d.id === 'string').slice(0, MAX_DIALOGS).map((d) => ({
          id: d.id,
          chatId: d.chatId || '',
          title: d.title || 'Без названия',
          at: d.at || Date.now(),
          msgs: (Array.isArray(d.msgs) ? d.msgs : []).map((m) => ({
            role: m.role,
            text: String(m.text || '').slice(0, 6000),
            status: m.status === 'loading' ? 'stopped' : m.status,
            asset: '',
            messageId: '',
            queryId: '',
            docModify: false,
            meituModify: false,
            attachments: []
          }))
        }));
        if (moved.length) localStorage.setItem(KEY(), JSON.stringify(moved));
      }
    }
  } catch (e) { /* не вышло — просто начнём с чистого списка */ }
  try {
    localStorage.removeItem('cloud.ai.hist.v1');
    localStorage.removeItem('cloud.ai.answers.v1');
  } catch (e) {}
}

/* Название беседы — по первому вопросу. */
export function titleFrom(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return 'Новый диалог';
  return t.length > 42 ? t.slice(0, 41) + '…' : t;
}

export function when(ts) {
  const d = new Date(ts || Date.now());
  const now = new Date();
  const two = (n) => (n < 10 ? '0' + n : '' + n);
  const sameDay = d.getDate() === now.getDate() && d.getMonth() === now.getMonth();
  return (sameDay ? '' : two(d.getDate()) + '.' + two(d.getMonth() + 1) + ' ') + two(d.getHours()) + ':' + two(d.getMinutes());
}

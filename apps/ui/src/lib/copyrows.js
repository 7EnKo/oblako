/* ВНИМАНИЕ: МЁРТВЫЙ КОД.
   Этот файл нигде не подключён в текущем клиенте (нет ни одного импорта),
   и в сборку он не попадает. Оставлен как заготовка прежней (до перехода на
   SvelteKit) архитектуры — возможность «копия беседы на устройстве».
   Перед использованием сверить с текущим клиентом. */
/* ============================================================
   Правила копии беседы — в одном месте.

   Копия беседы — это строки сообщений, которые лежат на устройстве и дают
   мгновенный показ после обновления страницы. Работа над ними (копирование
   нужных полей, облегчение старших строк, подсчёт объёма) — это счёт, а не
   показ: её можно делать где угодно. Здесь она собрана так, чтобы её брать
   и из главного потока, и из отдельного потока копии.

   Ни окна, ни разметки, ни обращений к службе здесь нет — только строки.
   ============================================================ */
import { slimSteps } from './aiSteps.js';

/* Сколько строк держим в копии. Предел задан и числом строк, и объёмом. */
export const COPY_ROWS = 800;
export const COPY_BYTES = 3000000;
/* Сколько самых свежих строк копия хранит целиком — примерно один экран.
   У остальных остаётся только основа: кто, что сказал, когда, какие файлы;
   картинки, лента шагов и разбор ответов собираются заново из копии файлов
   ответов — это быстро и идёт вслед за показом. */
export const COPY_FULL_ROWS = 10;
/* Сколько строк копии показываем сразу, когда беседа открывается. Ровно одна
   порция беседы (столько же даёт и служба): старшее ждёт в запасе и подаётся
   кнопкой «Загрузить ещё» без похода в сеть. Больше показывать нельзя — после
   перезагрузки в показ и в память встало бы всё, что было пролистано. */
export const SHOW_SNAP = 10;

/* Строка беседы в том виде, в каком она идёт в копию: только нужные поля,
   без того, что принадлежит показу (место на экране, готовность). */
export function copyRow(m) {
  return {
    role: m.role,
    text: m.text,
    status: m.status === 'loading' ? 'stopped' : m.status,
    asset: m.asset || '',
    messageId: m.messageId || '',
    queryId: m.queryId || '',
    created: Number(m.created || 0),
    answerTime: Number(m.answerTime || 0),
    docModify: !!m.docModify,
    meituModify: !!m.meituModify,
    attachments: m.attachments || [],
    blocks: m.blocks || [],
    /* Ленту шагов тоже сохраняем: иначе после возврата в беседу она пропадёт. */
    steps: slimSteps(m.steps),
    /* Отметки службы об окончании/отмене ответа — вместе с ним: иначе
       из памяти браузера ответ вернулся бы как незаконченный. */
    canceled: !!m.canceled,
    over: !!m.over
  };
}

/* Ответ считается законченным, только когда об этом сказала служба (или его
   отменили). Пока она молчит, строку в копию не кладём вовсе: после
   обновления страницы недописанный ответ надо показать заново — с начала и
   вместе с шагами размышления, — а не как готовый. */
export function finishedRow(m) {
  if (!m) return false;
  if (m.role !== 'user') return true;
  return !!(m.canceled || m.over || Number(m.answerTime || 0) > 0
    || m.status === 'done' || m.status === 'gone');
}

/* Облегчённая строка: у старших сообщений оставляем только основу. */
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

/* Отпечаток строки: по нему видно, менялась ли строка с прошлой присылки.
   Сравнивать сами строки дорого — они тяжелее в сотни раз. */
export function printRow(m) {
  const t = String((m && m.text) || '');
  return [m && m.role, m && m.status, t.length, t.slice(0, 24), t.slice(-24),
    Number((m && m.created) || 0), Number((m && m.answerTime) || 0),
    (m && m.messageId) || '', (m && m.queryId) || '',
    m && m.over ? 1 : 0, m && m.canceled ? 1 : 0,
    ((m && m.attachments) || []).length, ((m && m.blocks) || []).length,
    (m && m.steps && m.steps.length) ? 1 : 0].join('\u0001');
}

/* Опознание строки — одна и та же это строка или нет. Отличается от отпечатка
   тем, что не смотрит на ленту шагов и части ответа: в копии одна и та же
   строка может лежать и целиком, и облегчённо — это всё равно одна строка,
   и держать её дважды не нужно. */
export function keyRow(m) {
  const id = (m && (m.messageId || m.queryId)) || '';
  const created = Number((m && m.created) || 0);
  const t = String((m && m.text) || '');
  /* Строка без примет (ни номера, ни времени, ни текста) — не опознать:
     такую двойником не считаем и не выбрасываем. */
  if (!id && !created && !t) return '';
  return [m && m.role, id, created, t.length, t.slice(0, 32), t.slice(-32)].join('\u0001');
}

/* Облегчённая строка для отправки в отдельный поток. Тяжёлое — лента шагов,
   части ответа, картинки-вставки — в копию всё равно не пойдёт (для старших
   строк) или не нужно вовсе (для недописанных). Везти его через поток —
   значит снова занимать показ счётом. */
export function lightRow(m) {
  const at = (m.attachments || []).map((a) => {
    if (!a) return a;
    if (!a.preview && !a.raw && !a.pageThumbs) return a;
    const b = Object.assign({}, a);
    delete b.preview;
    delete b.raw;
    delete b.pageThumbs;
    return b;
  });
  return {
    role: m.role,
    text: m.text,
    status: m.status === 'loading' ? 'stopped' : m.status,
    asset: m.asset || '',
    messageId: m.messageId || '',
    queryId: m.queryId || '',
    created: Number(m.created || 0),
    answerTime: Number(m.answerTime || 0),
    docModify: !!m.docModify,
    meituModify: !!m.meituModify,
    attachments: at,
    blocks: [],
    steps: null,
    canceled: !!m.canceled,
    over: !!m.over
  };
}

/* Картинки-вставки к своему файлу берём у службы заново: их адреса со временем
   перестают открываться, а копия должна показываться и через день. */
export function stripPreviews(m) {
  if (!m || !(m.attachments || []).some((a) => a && a.preview)) return m;
  const at = (m.attachments || []).map((a) => {
    if (!a || !a.preview) return a;
    const b = Object.assign({}, a);
    delete b.preview;
    return b;
  });
  return Object.assign({}, m, { attachments: at });
}

/* Объём строки считаем один раз на сам объект строки: строки копии живут
   подолгу, а пересчёт объёма на каждой записи копии — самая дорогая её
   часть. Пересобираем строку — считаем заново. */
const sizes = new WeakMap();
export function rowBytes(m) {
  let b = sizes.get(m);
  if (b === undefined) {
    try { b = JSON.stringify(m).length + 1; } catch (e) { b = 0; }
    sizes.set(m, b);
  }
  return b;
}

/* Сливаем прежние строки копии с новыми: копия не должна таять от того, что
   пришла короткая правка показа. Двойников не держим — на одну и ту же
   строку оставляем свежую версию (она во втором списке). */
export function mergeRows(oldRows, newRows) {
  const old = oldRows || [];
  const nw = newRows || [];
  const inNew = new Set(nw.map(printRow));
  const out = [];
  for (let i = 0; i < old.length; i++) {
    if (!inNew.has(printRow(old[i]))) out.push(old[i]);
  }
  for (let i = 0; i < nw.length; i++) out.push(nw[i]);
  return out;
}

/* Обрезаем список до предела по числу и по объёму: отпускаем самые давние
   строки. Считаем объём от конца к началу — так видно, сколько остаётся. */
export function trimRows(rows, maxRows, maxBytes) {
  let arr = rows || [];
  if (arr.length > maxRows) arr = arr.slice(-maxRows);
  if (!arr.length) return arr;
  let total = 0;
  let cut = arr.length - 1;
  for (let i = arr.length - 1; i >= 0; i--) {
    const one = rowBytes(arr[i]);
    if (total + one > maxBytes && i < arr.length - 1) break;
    total += one;
    cut = i;
  }
  return cut > 0 ? arr.slice(cut) : arr;
}

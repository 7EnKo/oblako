/* ============================================================
   Скачивание файла в загрузки.
   Одно нажатие — один готовый файл, без новой вкладки: крупный файл
   отдаём браузеру скрытой рамкой (окно не мешает и не мелькает), а
   небольшой забираем целиком — так сразу видно, если файл не отдался.
   Имя всегда с расширением: без него скачанное часто не открывается.
   Правила одни и те же для беседы и для облака.

   Скачивания идут по очереди: нажали второй файл, пока готовится первый,
   — он не теряется, а встаёт следом. Строка состояния показывает, что
   происходит на самом деле: ждём ответа службы, сколько уже ждём, сколько
   байт пришло. Ссылка службы живёт недолго: если с ней не вышло или она
   слишком долго молчит, просим свежую и пробуем ещё раз.
   ============================================================ */

import { downloadLink, fileDownload, blobUrl, knownLink, linkAge, forgetLink } from './api.js';
import { toTypeOf } from './aiAttach.js';

/* Крупнее этого размера отдаём браузеру потóком: держать такой файл целиком
   в памяти страницы незачем. */
const VIA_FRAME = 8 * 1024 * 1024;

/* Сколько ждём ответа службы, прежде чем счесть ссылку устаревшей. Обычное
   дело — несколько секунд; если за это время байты так и не пошли, ссылку
   просим заново. */
const LINK_WAIT_MS = 12000;

/* Сколько ждём первые байты, когда файл отдаём скрытой рамкой. */
const FRAME_WAIT_MS = 12000;

/* Столько файл может молчать посреди передачи, прежде чем считать, что
   связь оборвалась. */
const BODY_STALL_MS = 20000;

/* Ссылка старше этого возраста — просим свежую сразу, не дожидаясь сбоя. */
const LINK_OLD_MS = 3 * 60 * 1000;

/* Подсказки наружу: сказать, что происходит, и придержать признак «занято».
   Что именно за подсказки — решает тот, кто зовёт: у беседы это строка внизу,
   у облака — строка под заголовком. */
function tell(h, msg, busy) {
  if (h && h.say) h.say(msg, busy);
}

function secs(t0) {
  return Math.max(0, Math.round((Date.now() - t0) / 1000));
}

/* Размер по-человечески: «2,3 МБ». */
function fmtSize(n) {
  const v = Number(n) || 0;
  if (v < 1024) return v + ' Б';
  if (v < 1024 * 1024) return (v / 1024).toFixed(v < 10240 ? 1 : 0).replace('.', ',') + ' КБ';
  if (v < 1024 * 1024 * 1024) return (v / 1048576).toFixed(1).replace('.', ',') + ' МБ';
  return (v / 1073741824).toFixed(2).replace('.', ',') + ' ГБ';
}

/* Пока идёт ожидание, раз в секунду обновляем строку: видно, что работа
   идёт и сколько уже ждём. Возвращает ручку «стоп». */
function ticker(h, text) {
  let stop = false;
  const id = setInterval(() => { if (!stop) tell(h, text(), true); }, 1000);
  return () => { stop = true; clearInterval(id); };
}

/* ---------- очередь ----------
   Скачивания идут по одному. Второе нажатие, пока готовится первое, не
   теряется: оно встаёт в очередь и начинается сразу после первого. У каждого
   задания свои подсказки — строка у того места, где нажали. */
const q = [];              /* ждут своей очереди */
let qNow = null;           /* идёт сейчас */
const qHeld = new Map();   /* у какой подсказки сколько заданий на руках */

function hold(h, on) {
  if (!h || typeof h.hold !== 'function') return;
  const n = (qHeld.get(h) || 0) + (on ? 1 : -1);
  if (n > 0) qHeld.set(h, n); else qHeld.delete(h);
  try { h.hold(n > 0); } catch (e) { /* необязательно */ }
}

function qDone(t, ok) {
  qNow = null;
  hold(t.hook, false);
  t.resolve(ok);
  qNext();
}

function qNext() {
  if (qNow) return;
  const t = q.shift();
  if (!t) return;
  qNow = t;
  let p;
  try { p = Promise.resolve(t.run()); } catch (e) { p = Promise.resolve(false); }
  p.then((ok) => qDone(t, !!ok), () => qDone(t, false));
}

function qAdd(key, hook, run, label) {
  const h = hook || {};
  const k = String(key || '');
  const dup = (k && qNow && qNow.key === k) || (k && q.some((t) => t.key === k));
  if (dup) {
    tell(h, 'Этот файл уже скачивается или ждёт очереди: ' + label, true);
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const task = { key: k, hook: h, run, resolve, label: String(label || 'файл') };
    q.push(task);
    hold(h, true);
    if (qNow) {
      const ahead = q.length - 1 + (qNow ? 1 : 0);
      tell(h, 'В очереди: ' + task.label + ' — впереди ещё ' + ahead + ' ' + plural(ahead, 'файл', 'файла', 'файлов'), true);
    }
    qNext();
  });
}

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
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

/* Строка о ходе передачи: сколько уже взято и сколько всего. */
function progressText(name, got, total) {
  if (total > 0) {
    const pct = Math.min(100, Math.floor(got * 100 / total));
    return 'Скачиваю: ' + name + ' — ' + pct + ' % (' + fmtSize(got) + ' из ' + fmtSize(total) + ')';
  }
  return 'Скачиваю: ' + name + ' — ' + fmtSize(got);
}

/* Что служба сказала в ответе-ошибке: у неё это поле «error». */
async function errText(res) {
  let t = '';
  try { t = await res.text(); } catch (e) { t = ''; }
  if (!t) return '';
  try {
    const j = JSON.parse(t);
    return String((j && (j.error || j.msg || j.message)) || '');
  } catch (e) { return ''; }
}

/* Одна попытка забрать файл целиком — с честным ходом: сколько уже ждём
   ответа службы и сколько байт пришло. Возвращает { ok, blob, res, size, msg }.
   «msg» — короткая причина, если не вышло (её и показываем). */
async function pull(url, name, h, o) {
  const t0 = Date.now();
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let slow = false;
  const timer = setTimeout(() => { slow = true; try { if (ac) ac.abort(); } catch (e) { /* необязательно */ } }, LINK_WAIT_MS);
  tell(h, 'Ждём ответа службы: ' + name + '…', true);
  const stopTick = ticker(h, () => 'Ждём ответа службы: ' + name + ' — прошло ' + secs(t0) + ' с…');
  let res = null;
  try {
    res = await fetch(url, ac ? { credentials: 'same-origin', signal: ac.signal } : { credentials: 'same-origin' });
  } catch (e) {
    clearTimeout(timer); stopTick();
    return { ok: false, msg: slow ? 'служба долго не отвечает — ссылка, похоже, устарела' : 'связь со службой не вышла' };
  }
  clearTimeout(timer); stopTick();
  const ct = String(res.headers.get('content-type') || '');
  if (!res.ok || ct.indexOf('json') >= 0) {
    const msg = await errText(res);
    return { ok: false, msg: msg || (res.ok ? 'служба ответила ошибкой' : ('служба ответила ' + res.status)) };
  }
  const total = Number(res.headers.get('content-length') || 0) || Number(o.size || 0) || 0;
  const parts = [];
  let got = 0;
  let lastAt = Date.now();
  let stalled = false;
  const watch = setInterval(() => {
    if (Date.now() - lastAt > BODY_STALL_MS) {
      stalled = true;
      try { if (ac) ac.abort(); } catch (e) { /* необязательно */ }
    }
  }, 1000);
  const stopBody = ticker(h, () => progressText(name, got, total));
  try {
    const reader = res.body && res.body.getReader ? res.body.getReader() : null;
    if (!reader) {
      const b = await res.blob();
      if (b && b.size) { parts.push(b); got = b.size; }
    } else {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const v = step.value;
        if (v && v.length) { parts.push(v); got += v.length; lastAt = Date.now(); }
      }
    }
  } catch (e) {
    clearInterval(watch); stopBody();
    return { ok: false, msg: stalled ? 'файл перестал приходить на середине' : 'файл оборвался на середине' };
  }
  clearInterval(watch); stopBody();
  if (!got) return { ok: false, msg: 'файл пришёл пустым' };
  const blob = new Blob(parts, { type: ct || 'application/octet-stream' });
  return { ok: true, blob, res, size: blob.size || got };
}

/* Отдаём готовый файл браузеру: без новой вкладки и всегда с расширением. */
function giveBlob(blob, res, name) {
  /* Имя берём у службы, если у нашего нет расширения: служба иногда отдаёт
     файл с урезанным именем, и без расширения он не открывается. */
  let out = name;
  try {
    const cd = (res && res.headers.get('content-disposition')) || '';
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
  return out;
}

/* Забираем файл у нашей страницы скачивания и отдаём браузеру готовым файлом.
   Если с прежней ссылкой не вышло (или она давно получена) — просим свежую
   через getUrl и пробуем ещё раз. */
async function hiddenTask(url, name, h, o) {
  let cur = url;
  let asked = false;
  const refresh = async () => {
    if (asked || !o.getUrl) return '';
    asked = true;
    tell(h, 'Просим свежую ссылку: ' + name + '…', true);
    try { const u = await o.getUrl(true); return (u && u !== '#') ? u : ''; } catch (e) { return ''; }
  };
  if (o.linkAt && o.getUrl && (Date.now() - Number(o.linkAt)) > LINK_OLD_MS) {
    const nxt = await refresh();
    if (nxt) cur = nxt;
  }
  for (let k = 0; k < 2; k++) {
    const r = await pull(cur, name, h, o);
    if (r.ok) {
      const spent = Math.max(0, Math.round((Date.now() - (o.t0 || Date.now())) / 1000));
      tell(h, 'Файл готов: ' + name + ' (' + fmtSize(r.size) + ') — передаю браузеру…', true);
      const out = giveBlob(r.blob, r.res, name);
      let done = 'Файл передан браузеру: ' + out + ' (' + fmtSize(r.size) + ')';
      if (spent > 5) done += '. Если браузер спросит разрешение на скачивание — нажмите «Разрешить»';
      tell(h, done);
      return true;
    }
    if (k === 0) {
      const nxt = await refresh();
      if (nxt) {
        tell(h, 'С прежней ссылкой не вышло (' + (r.msg || 'файл не отдался') + ') — пробуем со свежей…', true);
        cur = nxt;
        continue;
      }
      tell(h, 'Не получилось скачать: ' + name + ' — ' + (r.msg || 'файл не отдался'));
      return false;
    }
    tell(h, 'Не получилось скачать: ' + name + ' — ' + (r.msg || 'файл не отдался'));
    return false;
  }
  return false;
}

/* ---------- крупный файл: скрытая рамка ----------
   Окно не мелькает, качается сразу, а имя с расширением берётся из ответа
   службы. Рамка своя же (наш сервер), поэтому её содержимое видно: если
   служба не отдала файл, в ней окажется ответ с ошибкой — его прочтём и
   скажем честно, а ссылку попросим заново. */
function frameErr(fr) {
  let t = '';
  try { t = (fr.contentDocument && fr.contentDocument.body) ? (fr.contentDocument.body.innerText || '') : ''; } catch (e) { t = ''; }
  const s = String(t || '').trim();
  if (!s || s.length > 500) return '';
  try {
    const j = JSON.parse(s);
    if (j && (j.error || j.errno || j.code)) return String(j.error || j.msg || 'служба отказала');
  } catch (e) { /* не json */ }
  if (/error|ошибк|не найден|не скачал|forbidden|denied/i.test(s)) return s.slice(0, 140);
  return '';
}

function frameStart(url) {
  const fr = document.createElement('iframe');
  fr.style.display = 'none';
  fr.setAttribute('aria-hidden', 'true');
  const st = { fr, loaded: false, err: '', waiters: [] };
  fr.onload = () => {
    st.loaded = true;
    st.err = frameErr(fr);
    const ws = st.waiters; st.waiters = [];
    ws.forEach((f) => { try { f(); } catch (e) { /* необязательно */ } });
  };
  fr.src = url;
  document.body.appendChild(fr);
  return st;
}

function frameWait(st, ms) {
  return new Promise((resolve) => {
    if (st.loaded) { resolve(); return; }
    let done = false;
    const fin = () => { if (done) return; done = true; clearTimeout(id); resolve(); };
    const id = setTimeout(fin, ms);
    st.waiters.push(fin);
  });
}

/* Если ответ с ошибкой придёт уже после того, как мы перестали ждать,
   всё равно скажем о нём; рамку через пять минут уберём. */
function frameWatch(st, name, h) {
  const say = () => { if (st.err) tell(h, 'Не получилось скачать: ' + name + ' — ' + st.err); };
  if (st.loaded) say(); else st.waiters.push(say);
  setTimeout(() => { try { st.fr.remove(); } catch (e) { /* необязательно */ } }, 5 * 60 * 1000);
}

async function frameTask(url, name, size, h, o) {
  let cur = url;
  let asked = false;
  const refresh = async () => {
    if (asked || !o.getUrl) return '';
    asked = true;
    tell(h, 'Просим свежую ссылку: ' + name + '…', true);
    try { const u = await o.getUrl(true); return (u && u !== '#') ? u : ''; } catch (e) { return ''; }
  };
  if (o.linkAt && o.getUrl && (Date.now() - Number(o.linkAt)) > LINK_OLD_MS) {
    const nxt = await refresh();
    if (nxt) cur = nxt;
  }
  for (let k = 0; k < 2; k++) {
    const t0 = Date.now();
    const st = frameStart(cur);
    tell(h, 'Отдаю файл браузеру: ' + name + ' (' + fmtSize(size) + ') — ждём ответа службы…', true);
    const stopTick = ticker(h, () => 'Отдаю файл браузеру: ' + name + ' (' + fmtSize(size) + ') — ждём ответа службы, прошло ' + secs(t0) + ' с…');
    await frameWait(st, FRAME_WAIT_MS);
    stopTick();
    if (st.loaded && !st.err) {
      tell(h, 'Файл передан браузеру: ' + name + ' (' + fmtSize(size) + '). Дальше скачивание ведёт сам браузер');
      return true;
    }
    if (!st.loaded) {
      /* Ответа так и нет — обычно это значит, что браузер уже скачивает файл.
         Ошибку, если она придёт позже, всё равно покажем. */
      frameWatch(st, name, h);
      tell(h, 'Файл передан браузеру: ' + name + ' (' + fmtSize(size) + '). Дальше скачивание ведёт сам браузер. Если через полминуты оно не началось — нажмите ещё раз, попросим свежую ссылку');
      return true;
    }
    try { st.fr.remove(); } catch (e) { /* необязательно */ }
    if (k === 0) {
      const nxt = await refresh();
      if (nxt) {
        tell(h, 'С прежней ссылкой не вышло (' + st.err + ') — пробуем со свежей…', true);
        cur = nxt;
        continue;
      }
    }
    tell(h, 'Не получилось скачать: ' + name + ' — ' + (st.err || 'служба не отдала файл'));
    return false;
  }
  return false;
}

/* Забрать файл целиком (небольшой) и отдать браузеру готовым файлом.
   Возвращает обещание: сработает, когда файл передан браузеру или не вышло. */
export function saveHidden(url, name, hook, opt) {
  const h = hook || {};
  const o = Object.assign({}, opt || {});
  if (!o.t0) o.t0 = Date.now();
  const label = String(name || 'файл');
  const key = o.key || (url + '|' + label);
  return qAdd(key, h, () => hiddenTask(url, label, h, o), label);
}

/* Отдать файл браузеру: крупный — скрытой рамкой, небольшой — готовым файлом.
   opt: { getUrl: async (fresh) => адрес, linkAt: когда получена ссылка }. */
export function startDownload(url, name, size, hook, opt) {
  const h = hook || {};
  const o = Object.assign({}, opt || {});
  o.t0 = Date.now();
  o.size = Number(size) || 0;
  const n = Number(size || 0);
  const label = String(name || 'файл');
  const key = o.key || (url + '|' + label);
  if (n > VIA_FRAME || !(n > 0)) {
    return qAdd(key, h, () => frameTask(url, label, n, h, o), label);
  }
  return qAdd(key, h, () => hiddenTask(url, label, h, o), label);
}

/* Файл уже открыт в окне показа. Байты у окна уже есть, поэтому качаем по тому
   же адресу, по которому шёл показ: в службу не ходим и заново файл не тянем —
   берём готовое из памяти окна. Так же ведёт себя и беседа: адрес у неё уже
   под рукой, и показ со скачиванием идут одним путём. Крупный файл отдаём
   обычным путём: держать его целиком в памяти страницы незачем. */
export function downloadShown(url, f, hook) {
  const h = hook || {};
  const n = Number((f && f.size) || 0);
  if (!url || !(n > 0) || n > VIA_FRAME) return Promise.resolve(false);
  const name = saveName(f);
  return saveHidden(url, name, h, { size: n, key: 'shown|' + url + '|' + name });
}

/* Файл из облака: ссылку берём у службы, а отдаём её нашей странице скачивания.
   Тем же путём идёт и скачивание из беседы — поэтому поведение совпадает. */
export async function downloadOwn(f, hook) {
  const h = hook || {};
  const item = f || {};
  const name = saveName(item);
  const id = String(item.fs_id || item.doc_id || '');
  const viewName = item.server_filename || name;
  const wrap = (raw) => blobUrl(raw, viewName, '', true);

  /* Спросить адрес у службы: fresh — заново, не глядя на сохранённый. */
  const ask = async (fresh) => {
    if (!id) return '';
    if (fresh) forgetLink(id);
    let raw = '';
    if (!fresh && !knownLink(id)) tell(h, 'Готовим ссылку: ' + name + '…', true);
    try { raw = await downloadLink(id); } catch (e) { raw = ''; }
    if (!raw || raw === '#') {
      try {
        raw = await fileDownload({ docId: id, toType: toTypeOf(item), filename: item.server_filename || name });
      } catch (e) { raw = ''; }
    }
    return (raw && raw !== '#') ? wrap(raw) : '';
  };

  let url = item.raw || item.url || item.dlink || item.raw_url || item.download_url || item.link || item.src || '';
  let linkAt = 0;
  const age = id ? linkAge(id) : -1;
  if (age >= 0) linkAt = Date.now() - age;
  /* У вложения ответа адрес уже при нём; у своего файла спрашиваем ссылку по
     его номеру, а если служба не дала — тем же путём, каким её берёт беседа. */
  if (!url && id) {
    url = await ask(false);
    const a2 = linkAge(id);
    if (a2 >= 0) linkAt = Date.now() - a2;
  }
  if (!url || url === '#') { tell(h, 'Ссылку на файл получить не удалось.'); return false; }
  const getUrl = id ? (fresh) => ask(!!fresh) : null;
  return startDownload(url, name, item.size, h, { getUrl: getUrl, linkAt: linkAt });
}

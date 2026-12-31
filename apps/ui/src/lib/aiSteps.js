import { keepTextIds, dropRepeats } from './aiAttach.js';
/* Лента «шагов» ответа: рассуждения модели и обращения к инструментам
   (поиск, чтение и запись файлов, запуск команд и прочее).

   Служба присылает их отдельными событиями внутри ответа. Из этих событий
   собирается последовательность «мест размышления»: каждый такой блок стоит
   в ответе на своём месте — там, где он был на самом деле, между кусками
   готового текста. Поэтому состояние хранится не плоским списком, а набором
   групп:

     { parts: [ { at, title, secs, items: [ ... ] } ], title, active, done, secs, tools }

   `at` — сколько символов готового ответа уже было сказано к началу группы.
   По этому числу текст ответа разрезается и блоки размышления вставляются
   между его кусками — ровно так же, как это делает сам клиент.

   Каждый шаг несёт максимум подробностей:
     { kind:'tool'|'reasoning', callId, name, label, title, text,
       done, secs, d:{ path, name, command, content, repl, query, url, ... } }
*/

const CAP = {
  title: 300,
  label: 300,
  text: 2000,
  path: 400,
  name: 200,
  command: 4000,
  content: 8000,
  out: 20000,
  query: 500,
  url: 1000,
  question: 1000
};

function num(v) {
  const n = Number(v);
  return isFinite(n) ? n : 0;
}

function str(v) {
  return v === null || v === undefined ? '' : String(v);
}

/* Склейка кусков текста одного ответа. Служба нередко присылает уже
   показанный кусок ещё раз (например, перезапустив поток), и такие повторы
   не должны попадать в текст дважды — правило то же, что у показа текста. */
export function glueText(shown, chunk) {
  const a = str(shown);
  const b = str(chunk);
  if (!b) return a;
  if (!a) return b;
  if (b.length >= 8 && a.indexOf(b) >= 0) return a;
  const max = Math.min(a.length, b.length, 4000);
  for (let i = max; i >= 8; i--) {
    if (a.slice(a.length - i) === b.slice(0, i)) return a + b.slice(i);
  }
  return a + b;
}

function baseName(p) {
  const s = str(p);
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

function hostOf(u) {
  const s = str(u);
  try { return new URL(s).hostname.replace(/^www\./, ''); } catch (e) {
    const m = /^https?:\/\/([^/]+)/.exec(s);
    return m ? m[1].replace(/^www\./, '') : s;
  }
}

export function newSteps() {
  return { parts: [], title: '', chatTitle: '', active: false, done: false, secs: 0, tools: 0, toolBreak: {}, tok: null, open: null };
}

/* Пустая ли лента (чтобы не показывать пустую плашку). */
/* Страховка при возврате ленты из сохранённого вида: у каждого шага обязательно есть описание деталей,
   иначе показ ленты сбивается на шаге без деталей. */
export function ensureItemD(st) {
  if (!st) return st;
  const fix = (it) => {
    if (it && typeof it === 'object' && !it.d) it.d = {};
  };
  (Array.isArray(st.parts) ? st.parts : []).forEach((g) => { (g && Array.isArray(g.items) ? g.items : []).forEach(fix); });
  (Array.isArray(st.items) ? st.items : []).forEach(fix);
  return st;
}

export function stepsEmpty(st) {
  return !st || (!st.active && !(Array.isArray(st.parts) && st.parts.length) && !(Array.isArray(st.items) && st.items.length));
}

/* ---------- разбор доводов обращения ---------- */

function parseArgs(raw) {
  if (typeof raw !== 'string' || !raw) return {};
  const s = raw.trim();
  if (s.charAt(0) === '{' || s.charAt(0) === '[') {
    try { return JSON.parse(s); } catch (e) { /* ниже — наугад */ }
  }
  return {};
}

function guessArg(raw) {
  const s = str(raw).trim();
  if (!s) return {};
  const j = parseArgs(s);
  if (j && typeof j === 'object' && Object.keys(j).length) return j;
  const m = /"(?:query|url|q|text|prompt|link|href|file_path|path|command)"\s*:\s*"([^"]*)"/.exec(s);
  return m ? { query: m[1] } : {};
}

function diffText(repl) {
  const lines = [];
  (repl || []).slice(0, 30).forEach((r) => {
    const o = str(r.old); const n = str(r.neu);
    if (o) String(o).split('\n').slice(0, 8).forEach((l) => lines.push('- ' + l));
    if (n) String(n).split('\n').slice(0, 8).forEach((l) => lines.push('+ ' + l));
  });
  return lines.join('\n').slice(0, CAP.content);
}

/* Результат обращения: служба отдаёт его отдельным событием отдельным текстом
   (массив из кусочков). Достаём сам текст и, если есть, картинки. */
function parseOutput(raw) {
  const s = typeof raw === 'string' ? raw : (raw === null || raw === undefined ? '' : String(raw));
  if (!s) return { text: '', imgs: [] };
  const t = s.trim();
  if (t.charAt(0) === '[' || t.charAt(0) === '{') {
    try {
      const j = JSON.parse(t);
      const arr = Array.isArray(j) ? j : [j];
      const texts = [];
      const imgs = [];
      arr.forEach((x) => {
        if (x === null || x === undefined) return;
        if (typeof x !== 'object') { texts.push(String(x)); return; }
        if (typeof x.text === 'string' && x.text) { texts.push(x.text); return; }
        if (typeof x.content === 'string' && x.content) { texts.push(x.content); return; }
        if (x.url && /image|img|picture|photo/i.test(String(x.type || ''))) imgs.push(String(x.url));
      });
      if (texts.length || imgs.length) return { text: texts.join('\n'), imgs: imgs };
      return { text: '', imgs: [] };
    } catch (e) { return { text: s, imgs: [] }; }
  }
  return { text: s, imgs: [] };
}

/* Подробности обращения: что именно трогает инструмент. */
function detailOf(name, rawArgs, meta) {
  const a = (rawArgs && typeof rawArgs === 'object') ? rawArgs : guessArg(rawArgs);
  const d = {};
  const n = str(name);

  if (n === 'write_text_file') {
    const pc = a.path_and_content;
    if (Array.isArray(pc)) { d.path = str(pc[0]); d.content = str(pc[1]); }
    else if (typeof pc === 'string') { d.content = pc; }
    if (meta && meta.nameFull) d.name = str(meta.nameFull);
    if (meta && meta.lineCount) d.lines = num(meta.lineCount);
    if (typeof d.content === 'string') d.lines = d.lines || d.content.split('\n').length;
  } else if (n === 'edit_text_file') {
    d.path = str(a.file_path || a.path || '');
    const r = Array.isArray(a.replacements) ? a.replacements : [];
    d.repl = r.slice(0, 20).map((x) => ({
      old: str(x && (x.old !== undefined ? x.old : (x.old_str !== undefined ? x.old_str : (x.search !== undefined ? x.search : x.find)))),
      neu: str(x && (x.new !== undefined ? x.new : (x.new_str !== undefined ? x.new_str : (x.replace !== undefined ? x.replace : x.replaceWith))))
    }));
    d.content = diffText(d.repl);
  } else if (n === 'view_text_file') {
    d.path = str(a.file_path || a.path || '');
    if (a.ranges !== undefined && a.ranges !== null) d.ranges = str(JSON.stringify(a.ranges)).slice(0, 80);
  } else if (n === 'list_local_dir') {
    d.path = str(a.path || a.dir || '');
  } else if (n === 'execute_shell_command_streaming' || n === 'execute_shell_command' || n === 'run_command' || n === 'shell') {
    d.command = str(a.command || a.cmd || a.script || '');
  } else if (n === 'web_search_tool' || n === 'web_search') {
    d.query = str(a.query || a.q || '');
    if (a.source) d.source = str(a.source);
    if (a.num) d.limit = num(a.num);
  } else if (n === 'terabox_search_tool') {
    d.query = str(a.query || a.q || '');
  } else if (n === 'web_fetch_tool' || n === 'web_fetch') {
    d.url = str(a.url || a.link || '');
  } else if (n === 'present_files_tool' || n === 'present_file') {
    d.path = str(a.local_file_path || a.file_path || a.path || '');
  } else if (n === 'image_understanding_tool') {
    const u = a.image_urls || a.images;
    d.urls = Array.isArray(u) ? u.map(str).slice(0, 10) : (u ? [str(u)] : []);
    d.question = str(a.question || a.prompt || '');
  } else if (n === 'clarify_intent') {
    d.question = str(a.user_intent_summary || a.context_summary || '');
    const q = a.clarification_questions;
    d.ask = Array.isArray(q) ? q.map((x) => str(typeof x === 'string' ? x : (x && x.question) || '')).filter(Boolean).slice(0, 6) : [];
  } else {
    const g = guessArg(rawArgs);
    if (g.query) d.query = str(g.query);
    if (!d.query && g.url) d.url = str(g.url);
    if (!d.query && !d.url && g.path) d.path = str(g.path);
    if (!d.query && !d.url && !d.path && g.text) d.question = str(g.text);
  }
  return d;
}

/* Человеческое название шага. */
function labelOf(name, d) {
  const n = str(name);
  const dd = d || {};
  const file = dd.name || baseName(dd.path);
  if (n === 'write_text_file') return 'Запись файла' + (file ? ': ' + file : '');
  if (n === 'edit_text_file') return 'Правка файла' + (file ? ': ' + file : '');
  if (n === 'view_text_file') return 'Чтение файла' + (file ? ': ' + file : '');
  if (n === 'list_local_dir') return 'Просмотр папки' + (file ? ': ' + file : '');
  if (n === 'execute_shell_command_streaming' || n === 'execute_shell_command' || n === 'run_command' || n === 'shell') return 'Выполнение команды в оболочке';
  if (n === 'web_search_tool' || n === 'web_search') return 'Поиск в интернете' + (dd.query ? ': ' + dd.query : '');
  if (n === 'terabox_search_tool') return 'Поиск по облаку' + (dd.query ? ': ' + dd.query : '');
  if (n === 'web_fetch_tool' || n === 'web_fetch') return 'Открытие страницы' + (dd.url ? ': ' + hostOf(dd.url) : '');
  if (n === 'present_files_tool' || n === 'present_file') return 'Отправка файла' + (file ? ': ' + file : '');
  if (n === 'image_understanding_tool') return 'Разбор изображения';
  if (n === 'clarify_intent') return 'Уточняющий вопрос';
  if (!n) return 'Шаг';
  if (/fetch|browse|url|open|read|page/i.test(n)) return 'Чтение страницы' + (dd.url ? ': ' + hostOf(dd.url) : '');
  if (/search/i.test(n)) return 'Поиск' + (dd.query ? ': ' + dd.query : '');
  if (/code|python|run|exec/i.test(n)) return 'Выполнение кода';
  return 'Обращение: ' + n;
}

/* ---------- состояние: клонирование и правки ---------- */

function cloneState(st) {
  return {
    parts: (st.parts || []).map((g) => Object.assign({}, g, { items: (g.items || []).slice() })),
    items: (st.items || []).slice(),
    title: st.title || '',
    chatTitle: st.chatTitle || '',
    active: !!st.active,
    done: !!st.done,
    secs: num(st.secs),
    tools: num(st.tools),
    toolBreak: Object.assign({}, st.toolBreak || {}),
    tok: st.tok ? Object.assign({}, st.tok) : null,
    open: st.open || null
  };
}

function setItem(st, gi, ii, patch) {
  const g = st.parts[gi];
  if (!g) return null;
  const items = g.items.slice();
  items[ii] = Object.assign({}, items[ii], patch);
  st.parts[gi] = Object.assign({}, g, { items: items });
  return items[ii];
}

/* Куски ответа, которые модель пишет по ходу размышления. В самом клиенте они
   идут прямо между шагами (тёмным текстом), а последний ответ — ниже ленты.
   Поэтому копим такие куски и отдаём их в ленту перед следующим шагом. */
export function noteChunk(st, o) {
  if (!st || !st.parts || !st.parts.length) return st;      /* лента ещё не началась */
  const t = str(o && o.text);
  if (!t) return st;
  /* Тот же кусок служба иногда присылает вторично — второй записи не заводим. */
  if (t.length >= 8 && noteTailText(st).endsWith(t)) return st;
  const id = str(o && o.msgId);
  const at = Math.max(0, num(o && o.at) | 0);
  if (!Array.isArray(st.tq)) st.tq = [];
  const last = st.tq.length ? st.tq[st.tq.length - 1] : null;
  const tail = lastShownItem(st);
  /* Если между кусками встал шаг — это уже другая фраза, её ведём отдельно. */
  /* Пошёл текст ответа — текущий блок размышления закрываем: следующее
     размышление начнётся отдельным блоком, как в самом клиенте. */
  const gLast = st.parts[st.parts.length - 1];
  if (gLast) gLast.closed = true;
  const brk = !!st.brk;
  st.brk = false;
  const canMerge = !brk && !!(last && last.at + last.len === at && last.tail === tail
    && (!id || last.msgId === id));
  if (canMerge) {
    last.text += t;
    last.len += t.length;
  } else {
    st.tq.push({ msgId: id, at: at, len: t.length, text: t, tail: tail });
  }
  return st;
}

/* Между фразами встал шаг: недописанную фразу сразу отдаём в ленту, а
   следующую начинаем с новой записи — так фразы и стоят между блоками. */
export function noteBreak(st) {
  if (!st || !st.parts || !st.parts.length) return st;
  if (Array.isArray(st.tq) && st.tq.length) flushNotes(st);
  st.brk = true;
  return st;
}

/* Текст последней записи-фразы: и из очереди, и уже отданной в ленту. */
function noteTailText(st) {
  if (Array.isArray(st.tq) && st.tq.length) return str(st.tq[st.tq.length - 1].text);
  for (let i = st.parts.length - 1; i >= 0; i--) {
    const items = st.parts[i].items || [];
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k];
      if (!it) continue;
      if (it.kind === 'note') return str(it.text);
      break;
    }
  }
  return '';
}

/* Последняя показанная запись ленты: по ней видно, был ли между фразами шаг. */
function lastShownItem(st) {
  for (let i = st.parts.length - 1; i >= 0; i--) {
    const items = st.parts[i].items || [];
    for (let k = items.length - 1; k >= 0; k--) if (items[k]) return items[k];
  }
  return null;
}

/* Вынуть фразу из хвоста последнего размышления. В клиенте такие фразы стоят
   отдельными строками между блоками, а служба подаёт их ещё и внутри текста
   мысли — оттуда получался дубль и слипание без пробела. */
function pullOutOfSteps(st, text) {
  if (!text) return;
  for (let g = st.parts.length - 1; g >= 0; g--) {
    const items = st.parts[g].items || [];
    for (let k = items.length - 1; k >= 0; k--) {
      const it = items[k];
      if (!it) continue;
      const body = str(it.text);
      if (!body) continue;
      if (it.kind === 'reasoning' && body.endsWith(text)) {
        items[k] = Object.assign({}, it, {
          text: body.slice(0, body.length - text.length).replace(/[\s]+$/, '')
        });
      }
      return;
    }
  }
}

/* Накопленный текст отдаём в ленту — там он и должен быть виден. */
/* Фразы, сказанные по ходу ответа, в ленту шагов больше не подмешиваем: они
   остаются в самом тексте ответа. Лента в этом месте закрывается и после
   текста открывается заново — так же, как это делает сам клиент. */
function flushNotes(st) {
  if (Array.isArray(st.tq)) st.tq = [];
}

function newItem(kind, callId, name, now, msgId, seq) {
  return { kind: kind, callId: callId || '', msgId: msgId || '', seq: num(seq), name: str(name), label: '', title: '', text: '', done: false, secs: 0, d: {}, t0: now || 0 };
}

/* Один и тот же шаг узнаём по двум номерам: служба называет обращение то
   call_id, то номером записи (msg_id) — у части событий первый пустой.
   По ним же гасим повторы, когда служба присылает ленту заново. */
function findCall(st, callId, msgId, seq) {
  const cid = str(callId);
  const mid = str(msgId);
  const sq = num(seq);
  if (!cid && !mid && !sq) return null;
  for (let gi = st.parts.length - 1; gi >= 0; gi--) {
    const its = st.parts[gi].items;
    for (let ii = its.length - 1; ii >= 0; ii--) {
      const it = its[ii];
      if (!it || it.kind !== 'tool') continue;
      if (cid && str(it.callId) === cid) return { gi: gi, ii: ii };
      if (mid && str(it.msgId) === mid) return { gi: gi, ii: ii };
      if (sq && num(it.seq) === sq) return { gi: gi, ii: ii };
    }
  }
  return null;
}

/* Из ленты убираем шаг с тем же номером записи: он остался от прежней попытки,
   а служба после перезапуска начала ленту заново. */
function dropSeq(st, seq) {
  const sq = num(seq);
  if (!sq) return;
  for (let gi = st.parts.length - 1; gi >= 0; gi--) {
    const its = st.parts[gi].items;
    for (let ii = its.length - 1; ii >= 0; ii--) {
      const it = its[ii];
      if (!it || it.kind !== 'tool' || num(it.seq) !== sq) continue;
      if (st.open && st.open.gi === gi && st.open.ii === ii) st.open = null;
      else if (st.open && st.open.gi === gi && st.open.ii > ii) st.open.ii -= 1;
      its.splice(ii, 1);
    }
  }
}

/* Закрываем текущий «идущий» шаг: считаем его длительность (в живом режиме). */
function closeOpen(st, now) {
  const o = st.open;
  if (!o) return;
  const g = st.parts[o.gi];
  const it = g && g.items[o.ii];
  if (it) {
    const patch = {};
    if (now > 0 && !it.secs && o.t0) patch.secs = Math.max(0.1, (now - o.t0) / 1000);
    if (!it.done) patch.done = true;
    if (Object.keys(patch).length) setItem(st, o.gi, o.ii, patch);
  }
  st.open = null;
}

/* Группа для нового шага. Новый блок начинаем только по явному сигналу
   службы (non-textblock) и только в живом показе: раньше блок резался ещё и
   по выросшему тексту ответа, и один ход рассуждений распадался на куски по
   11—19 шагов — в самом клиенте он сплошной. При возврате к ответу (merge)
   лента тем более продолжается одним блоком. */
function ensureGroup(st, len) {
  if (!st.parts.length) {
    st.parts.push({ at: num(len), title: '', secs: 0, items: [] });
    return 0;
  }
  const gi = st.parts.length - 1;
  const g = st.parts[gi];
  /* Текст ответа пошёл — блок размышления на этом закончился. Следующее
     размышление начинается новым блоком: в клиенте блоки идут вперемежку с
     тем, что агент пишет человеку, а не одним сплошным полотном. */
  if (g.closed) {
    st.parts.push({ at: num(len), title: '', secs: 0, items: [] });
    return st.parts.length - 1;
  }
  return gi;
}

/* ---------- один шаг ---------- */

/* Устойчивый номер шага: он один и тот же при любом разборе (и в переписке,
   и в живом ответе), поэтому шаги всегда встают на своё место. */
export function assignKeys(st) {
  if (!st || !st.parts) return st;
  let n = 0;
  st.parts.forEach((g) => { ((g && g.items) || []).forEach((it) => { if (it && typeof it === 'object') it.k = n++; }); });
  return st;
}

function applyStep(st, p, ctx) {
  const type = String(p.type || '');
  const object = String(p.object || '');
  const status = String(p.status || '');
  const meta = (p.metadata && typeof p.metadata === 'object') ? p.metadata : {};
  const len = num(ctx.len);
  const now = ctx.live ? (num(ctx.now) || Date.now()) : 0;

  /* Начало и конец «блока обдумывания»: явный сигнал новой группы. */
  if (type === 'non-textblock' && object === 'message') {
    if (status === 'in_progress') {
      ensureGroup(st, len, !ctx.merge, now, ctx.merge);
      st.active = true;
      st.done = false;
    } else if (status === 'completed') {
      st.active = false;
    }
    return st;
  }

  /* Обращение к инструменту и его результат. */
  if ((type === 'plugin_call' || type === 'plugin_call_output') && object === 'content') {
    const d = (p.data && typeof p.data === 'object') ? p.data : {};
    const callId = str(d.call_id || meta.call_id);
    const msgId = str(p.msg_id || d.msg_id || meta.msg_id);
    const seq = num(p.sequence_number);
    const name = str(d.name || '');
    let ref = findCall(st, callId, msgId, seq);
    if (!ref && seq && num(st.maxSeq) > seq) {
      /* Номер записи меньше уже показанного — служба начала ленту заново
         (перезапуск ответа). Прежний шаг с тем же номером убираем, чтобы
         он не показался второй раз. */
      dropSeq(st, seq);
    }
    if (seq && seq > num(st.maxSeq)) st.maxSeq = seq;
    if (!ref) {
      const gi = ensureGroup(st, len);
      closeOpen(st, now);
      flushNotes(st);
      st.parts[gi].items.push(newItem('tool', callId, name, now, msgId, seq));
      ref = { gi: gi, ii: st.parts[gi].items.length - 1 };
      if (now > 0) st.open = { gi: gi, ii: ref.ii, t0: now };
    }
    const item = (st.parts[ref.gi] && st.parts[ref.gi].items[ref.ii]) || {};
    if (type === 'plugin_call') {
      const args = parseArgs(d.arguments);
      const dd = detailOf(name || item.name, args, meta);
      if (meta.nameFull && !dd.name) dd.name = str(meta.nameFull);
      if (meta.lineCount && !dd.lines) dd.lines = num(meta.lineCount);
      if (typeof meta.contentDelta === 'string' && meta.contentDelta) {
        const prev = str((item.d && item.d.content) || '');
        if (meta.contentDelta.length >= prev.length) dd.content = meta.contentDelta;
      }
      const patch = {};
      if (name && !item.name) patch.name = name;
      if (callId && !item.callId) patch.callId = callId;
      if (msgId && !item.msgId) patch.msgId = msgId;
      if (Object.keys(dd).length) {
        patch.d = Object.assign({}, item.d || {}, dd);
        patch.label = labelOf(name || item.name, patch.d);
      }
      if (Object.keys(patch).length) setItem(st, ref.gi, ref.ii, patch);
    } else {
      const dm = (d.metadata && typeof d.metadata === 'object') ? d.metadata : {};
      const patch = {};
      if (name && !item.name) patch.name = name;
      if (callId && !item.callId) patch.callId = callId;
      if (msgId && !item.msgId) patch.msgId = msgId;
      const dd = Object.assign({}, item.d || {});
      let changed = false;
      const po = parseOutput(d.output);
      if (po.text) { dd.out = po.text; changed = true; }
      if (po.imgs.length) { dd.imgs = po.imgs.slice(0, 12); changed = true; }
      if (dm.query && !dd.query) { dd.query = str(dm.query); changed = true; }
      if (num(dm.count)) { dd.count = num(dm.count); changed = true; }
      if (dm.source) { dd.source = str(dm.source); changed = true; }
      if (dm.url && !dd.url) { dd.url = str(dm.url); changed = true; }
      if (num(dm.length)) { dd.length = num(dm.length); changed = true; }
      if (dm.status_code !== undefined) { dd.code = num(dm.status_code); changed = true; }
      if (num(dm.answer_len)) { dd.answer_len = num(dm.answer_len); changed = true; }
      if (num(dm.image_count)) { dd.image_count = num(dm.image_count); changed = true; }
      if (dm.model) { dd.model = str(dm.model).slice(0, 60); changed = true; }
      if (dm.success !== undefined && dm.success !== null) { dd.ok = !!dm.success; changed = true; }
      if (hasList(dm.artifacts)) { dd.art = dm.artifacts.map(str).slice(0, 12); changed = true; }
      if (dm.blocked) { dd.blocked = true; changed = true; }
      if (dm.guard) { dd.guard = true; changed = true; }
      if (dm.truncated) { dd.truncated = true; changed = true; }
      if (dm.oversized) { dd.oversized = true; changed = true; }
      if (dm.awaiting_user_input) { dd.await = true; changed = true; }
      if (changed) {
        patch.d = dd;
        patch.label = labelOf(name || item.name, dd);
      }
      if (status === 'completed') patch.done = true;
      if (Object.keys(patch).length) setItem(st, ref.gi, ref.ii, patch);
      if (status === 'completed' && st.open && st.open.gi === ref.gi && st.open.ii === ref.ii) closeOpen(st, now);
    }
    return st;
  }

  /* Человеческое название шага и его длительность. */
  if (type === 'plugin_call_summary' && status === 'completed') {
    const ref = findCall(st, str(meta.call_id), str(meta.msg_id));
    if (ref) {
      const it = st.parts[ref.gi].items[ref.ii];
      const patch = { done: true };
      if (meta.summary_title) patch.title = str(meta.summary_title);
      if (num(meta.timeLast)) patch.secs = num(meta.timeLast);
      setItem(st, ref.gi, ref.ii, patch);
      if (st.open && st.open.gi === ref.gi && st.open.ii === ref.ii) st.open = null;
    }
    return st;
  }

  /* Текст самих рассуждений (по кусочкам во время генерации). */
  if (type === 'reasoning' && object === 'content') {
    const gi = ensureGroup(st, len, false, now);
    const items = st.parts[gi].items;
    let ii = items.length - 1;
    let item = ii >= 0 ? items[ii] : null;
    if (!item || item.kind !== 'reasoning' || item.done) {
      closeOpen(st, now);
      flushNotes(st);
      items.push(newItem('reasoning', '', '', now));
      ii = items.length - 1;
      item = items[ii];
      if (now > 0) st.open = { gi: gi, ii: ii, t0: now };
    }
    const t = typeof p.text === 'string' ? p.text : '';
    if (t) {
      const cur = String(item.text || '');
      const next = p.delta === true ? (cur + t) : (t.length >= cur.length ? t : cur);
      setItem(st, gi, ii, { text: next });
    }
    if (status === 'completed') {
      setItem(st, gi, ii, { done: true });
      if (st.open && st.open.gi === gi && st.open.ii === ii) st.open = null;
    }
    return st;
  }

  /* Итог рассуждений: заголовок и краткое содержание. */
  if (type === 'reasoning_summary' && status === 'completed') {
    if (meta.is_success === false) return st;
    const title = str(meta.summary_title);
    const text = str(meta.summary_content);
    if (!title && !text) return st;
    const gi = ensureGroup(st, len, false, now);
    closeOpen(st, now);
    st.parts[gi].items.push({ kind: 'reasoning', callId: '', name: '', label: '', title: title, text: text, done: true, secs: num(meta.timeLast), d: {}, t0: 0 });
    return st;
  }

  /* Общий заголовок блока размышления. */
  if (type === 'non-textblock_summary' && status === 'completed') {
    const title = str(meta.summary_title);
    if (!title) return st;
    if (st.parts.length) st.parts[st.parts.length - 1] = Object.assign({}, st.parts[st.parts.length - 1], { title: title });
    return st;
  }

  /* Разбивка по инструментам (в подписи под лентой) — храним как есть.
     Число шагов отсюда не берём: служба считает его отдельно и точнее. */
  if (type === 'reasoning_stat') {
    try {
      const ts = JSON.parse(meta.tools_stat || '{}');
      if (ts && typeof ts === 'object') st.toolBreak = ts;
    } catch (e) { /* оставим как было */ }
    return st;
  }

  /* Счёт токенов за ответ: сколько ушло на вопрос, на ответ и на
     размышление. Служба присылает его по каждому кругу (с обращением к
     инструменту кругов бывает несколько) — складываем всё вместе. Лежит он
     либо отдельным событием, либо частью общего события ответа. */
  if (type === 'token_stat' || Array.isArray(p.output)) {
    const add = (it) => {
      const m = (it && it.metadata && typeof it.metadata === 'object') ? it.metadata : null;
      if (!m) return false;
      const u = (m.usage && typeof m.usage === 'object') ? m.usage : null;
      if (!u) return false;
      const det = (u.completion_tokens_details && typeof u.completion_tokens_details === 'object') ? u.completion_tokens_details : {};
      const pdet = (u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object') ? u.prompt_tokens_details : {};
      const t = st.tok ? Object.assign({}, st.tok) : { p: 0, c: 0, r: 0, t: 0, n: 0, k: 0, m: '' };
      const p = num(u.prompt_tokens);
      const c = num(u.completion_tokens);
      t.p += p;
      t.c += c;
      t.r += num(det.reasoning_tokens);
      /* Часть вопроса, которая уже лежала в кэше: служба считает её по
         отдельной, гораздо меньшей цене. */
      t.k += num(pdet.cached_tokens);
      t.t += num(u.total_tokens) || (p + c);
      t.n += 1;
      if (m.model) t.m = str(m.model).slice(0, 80);
      st.tok = t;
      return true;
    };
    let got = false;
    if (type === 'token_stat') got = add(p) || got;
    (p.output || []).forEach((it) => { if (it && String(it.type) === 'token_stat') got = add(it) || got; });
    if (type === 'token_stat') return st;
  }

  /* Тема беседы, как её назвал сам сервис. */
  if (type === 'summary') {
    const t = str(meta.summary);
    if (t) st.chatTitle = t.slice(0, CAP.title);
    return st;
  }

  /* Итог по всей реплике: общее время и число обращений. */
  if (type === 'reply_stat') {
    closeOpen(st, now);
    if (num(meta.timeLast)) st.secs = num(meta.timeLast);
    if (num(meta.toolCount)) st.tools = num(meta.toolCount);
    st.active = false;
    st.done = true;
    return st;
  }

  return st;
}

/* Принимаем одно событие ответа и обновляем ленту шагов.
   Для живого режима передаём ctx = { textLen, now } — тогда длительность
   шагов меряется по часам браузера, а группы режутся по уже показанному тексту. */
export function ingestSteps(state, p, ctx) {
  if (!p || typeof p !== 'object' || !p.type) return state;
  const type = String(p.type);
  /* Сигнал текста от службы: блок размышления на этом закончился. */
  if (type === 'text') {
    const st0 = state ? cloneState(state) : newSteps();
    const gl = st0.parts && st0.parts[st0.parts.length - 1];
    if (gl) gl.closed = true;
    return st0;
  }   /* текст ведём отдельно, в самом сообщении */
  const c = ctx || {};
  const st = state ? cloneState(state) : newSteps();
  /* Новое событие шага — граница между фразами: недописанную фразу сразу
     отдаём в ленту, а следующую начинаем отдельной записью. Иначе фразы
     слипались в одну строку и двоились. */
  if (Array.isArray(st.tq) && st.tq.length) flushNotes(st);
  st.brk = true;
  return assignKeys(applyStep(st, p, { len: num(c.textLen), now: num(c.now), live: c.live !== false, merge: !!c.merge, light: !!c.light }) || st);
}

/* Закрываем текущий шаг, когда пошёл готовый текст ответа:
   рассуждение на этом закончилось. */
/* Отпечаток ленты: по нему видно, изменил ли шаг хоть что-нибудь. */
function lentaStamp(st) {
  const parts = (st && st.parts) || [];
  let out = parts.length + ':' + ((st && st.active) ? 1 : 0);
  for (let i = 0; i < parts.length; i++) {
    const its = parts[i].items || [];
    out += '|' + its.length;
    for (let j = 0; j < its.length; j++) {
      const it = its[j];
      out += '|' + str(it.kind) + ':' + str(it.callId) + ':' + str(it.msgId) + ':' + num(it.seq) + ':' + str(it.title).length + ':' + str(it.text).length;
    }
  }
  return out;
}

/* Повторяет ли пришедший шаг уже показанный. Нужно на возврате после
   перезагрузки: служба проигрывает ленту с начала, и чтобы шаги не
   удвоились, ленту собираем заново — так делает и родной клиент. */
export function stepRepeats(state, p, textLen) {
  if (!state || !(state.parts && state.parts.length)) return false;
  if (!p || typeof p !== 'object' || !p.type || String(p.type) === 'text') return false;
  const before = lentaStamp(state);
  const after = lentaStamp(applyStep(cloneState(state), p, { len: num(textLen), now: 0, live: false }));
  return before === after;
}

export function stepTick(state, ctx) {
  if (!state || !state.open) return state;
  const st = cloneState(state);
  closeOpen(st, num(ctx && ctx.now) || Date.now());
  return st;
}

/* ---------- пересчёт мест под нормализованный текст ---------- */

/* Тот же текст, что показывает служба: сжатие двойных пустых строк и обрезка
   краёв. Возвращаем и карту «сырой знак → знак в показываемом тексте»,
   чтобы места групп встали ровно на свои позиции. */
function normalizeMap(raw) {
  const out = [];
  const map = new Array(raw.length + 1);
  let i = 0;
  while (i < raw.length) {
    if (raw.charAt(i) === '\n') {
      let j = i;
      while (j < raw.length && raw.charAt(j) === '\n') j++;
      const k = j - i;
      const emit = k >= 3 ? 2 : k;
      const start = out.length;
      for (let x = 0; x < k; x++) map[i + x] = start;
      for (let x = 0; x < emit; x++) out.push('\n');
      map[j] = out.length;
      i = j;
    } else {
      map[i] = out.length;
      out.push(raw.charAt(i));
      i++;
    }
  }
  map[raw.length] = out.length;
  const s = out.join('');
  let a = 0;
  let b = s.length;
  while (a < b && /\s/.test(s.charAt(a))) a++;
  while (b > a && /\s/.test(s.charAt(b - 1))) b--;
  return { text: s.slice(a, b), map: map, start: a, len: b - a };
}

function mapOffset(norm, rawAt) {
  const idx = Math.max(0, Math.min(num(rawAt), norm.map.length - 1));
  let m = norm.map[idx];
  if (m === undefined || m === null) m = norm.text.length + norm.start;
  let v = m - norm.start;
  if (v < 0) v = 0;
  if (v > norm.len) v = norm.len;
  return v;
}

/* Прогоняем по ленте файла ответа — так шаги восстанавливаются в переписке.
   Учитываем и куски текста: они задают, где именно стоят группы размышления. */
export function ingestStepsPayloads(state, payloads, opts) {
  let st = state ? cloneState(state) : newSteps();
  const texts = {};
  const order = [];
  const list = (payloads || []).filter((p) => p && typeof p === 'object' && p.type);
  const textIdOf = (p) => String((p.object === 'message' ? (p.id || p.msg_id) : (p.msg_id || p.id)) || 'text');
  /* Сначала собираем куски текста ответа, потом решаем, какие из них показывать:
     служба иногда присылает один и тот же кусок дважды под разными номерами. */
  list.forEach((p) => {
    if (p.type !== 'text') return;
    const id = textIdOf(p);
    const t = str(p.text);
    if (!t) return;
    if (texts[id] === undefined) { texts[id] = ''; order.push(id); }
    /* Повторно присланный кусок не удваиваем — склеиваем по общему месту. */
    if (p.delta === true) texts[id] = glueText(texts[id], t);
    else texts[id] = t.length >= texts[id].length ? t : texts[id];
  });
  const kept = keepTextIds(order, texts);
  const has = (id) => kept.indexOf(id) >= 0;
  /* Сколько знаков каждого куска уже показано к этому месту. Считаем по шагам,
     как это делал прежний разбор: место блока — это длина текста на тот
     момент, поэтому блоки и встают точно между кусками ответа. */
  const seenLen = {};
  const seenText = {};
  /* Место в тексте считаем по тем кускам, что действительно показываем, — иначе
     блоки размышлений встали бы не на своё место. */
  const rawLen = () => {
    let n = 0;
    let c = 0;
    for (let i = 0; i < order.length; i++) {
      const k = order[i];
      if (!has(k) || !seenLen[k]) continue;
      n += seenLen[k];
      c++;
    }
    return n + 2 * Math.max(0, c - 1);
  };
  list.forEach((p) => {
    if (p.type === 'text') {
      /* Текст между размышлениями: блок на этом закрывается, а следующее
         размышление начнётся отдельным блоком — как в самом клиенте. */
      const id = textIdOf(p);
      const t = str(p.text);
      if (t) {
        /* Место блока считаем по тому же склеенному тексту, что и показываем. */
        seenText[id] = p.delta === true ? glueText(seenText[id], t) : (t.length >= str(seenText[id]).length ? t : seenText[id]);
        seenLen[id] = str(seenText[id]).length;
      }
      const gl = st.parts && st.parts[st.parts.length - 1];
      /* Блок закрываем даже пустым: служба поднимает «блок обдумывания» в
         самом начале хода и тут же закрывает его без шагов, а слова человеку
         пишет уже после. Если такой пустой блок не закрыть, следующие за
         текстом вызовы инструментов попадут в него, и текст нарисуется
         ПОСЛЕ блока с инструментами вместо «до» него. */
      if (has(id) && gl) gl.closed = true;
      return;
    }
    const live = !!(opts && opts.live);
    /* Живому ответу часы берём не одни на всех, а время прихода каждого
       события: иначе недолгие шаги выходили бы короче, чем были. */
    const at = live ? (num(p.live_time) || num(opts && opts.now) || Date.now()) : 0;
    st = applyStep(st, p, { len: rawLen(), now: at, live: live, light: !!(opts && opts.light) });
  });
  if (st.parts && st.parts.length) {
    const raw = dropRepeats(order.filter(has).map((k) => str(texts[k])).join('\n\n'));
    const norm = normalizeMap(raw);
    st.parts = st.parts.map((g) => Object.assign({}, g, { at: mapOffset(norm, g.at) }));
  }
  st.open = null;
  return assignKeys(st);
}

/* ---------- один список событий ответа ----------

   Ответ приходит событиями: и когда он пишется (потоком), и когда его
   читаешь потом (файлом). Раньше эти два пути вели ленту шагов каждый
   по-своему — отсюда и повторы, и разные картинки у живого ответа и у того
   же ответа в переписке.

   Теперь события складываются в один список на сообщение, а лента шагов
   выводится из него одним и тем же правилом. Событие, пришедшее второй раз
   (служба перезапускает поток и повторяет уже присланное), узнаётся по
   своему месту в записи и не добавляется — копий не появляется.   */

/* Приметная черта события: его место в записи. У одного и того же события
   она всегда одна и та же, у разных — разная. Если места в записи нет,
   опознаём событие по содержимому. */
export function eventKey(p) {
  if (!p || typeof p !== 'object') return '';
  const type = str(p.type);
  if (!type) return '';
  const obj = str(p.object);
  const m = (p.metadata && typeof p.metadata === 'object') ? p.metadata : {};
  const id = String(p.id || p.msg_id || '');
  const call = String(m.call_id || m.msg_id || (p.data && p.data.call_id) || '');
  const seq = (p.sequence_number === undefined || p.sequence_number === null) ? '' : String(p.sequence_number);
  if (seq !== '') return [type, obj, seq, id, call].join('|');
  /* Без места в записи — опознаём по содержимому: вид, адресат и начало
     текста. Такой приметы достаточно, чтобы отличить одно событие от другого. */
  return [type, obj, id, call, String(p.delta === true), String(p.status || ''), str(p.text).slice(0, 160)].join('|');
}

/* Признак содержимого события. Нужен для повторов, которые служба присылает
   заново: при перезапуске потока место в записи у них новое, а само событие
   то же самое. Куски, которые служба наращивает по частям, сюда не берём —
   у них каждый кусочек свой. */
export function contentKey(p) {
  if (!p || typeof p !== 'object') return '';
  const type = str(p.type);
  if (!type || type === 'text' || p.delta === true) return '';
  const m = (p.metadata && typeof p.metadata === 'object') ? p.metadata : {};
  const d = (p.data && typeof p.data === 'object') ? p.data : {};
  return [type, str(p.object), str(p.status), String(p.id || ''), String(p.msg_id || ''),
    String(m.call_id || d.call_id || ''), str(m.summary_title || ''), str(m.summary || ''),
    str(m.summary_content).slice(0, 200), str(p.text).slice(0, 200)].join('\u0001');
}

/* Что уже разобрано в этом списке. Держим рядом со списком, в слабой памяти:
   как только список перестаёт быть нужен, память освобождается сама. */
const EVENT_KEYS = new WeakMap();

/* Дополняем список событий ответа тем, чего в нём ещё нет. Возвращаем число
   добавленных записей: ноль — значит, всё это мы уже видели. */
export function addAnswerEvents(list, add) {
  const arr = Array.isArray(list) ? list : null;
  if (!arr) return 0;
  let keys = EVENT_KEYS.get(arr);
  if (!keys) {
    /* Список мог прийти уже с событиями (например, его перенесли из старого
       сообщения) — сначала соберём приметы того, что в нём есть. */
    keys = new Set();
    arr.forEach((p) => {
      const k = eventKey(p); if (k) keys.add(k);
      const f = contentKey(p); if (f) keys.add('f:' + f);
    });
    EVENT_KEYS.set(arr, keys);
  }
  let n = 0;
  (add || []).forEach((p) => {
    if (!p || typeof p !== 'object' || !p.type) return;
    const k = eventKey(p);
    const f = contentKey(p);
    if (f && keys.has('f:' + f)) return;
    if (!k || keys.has(k)) return;
    keys.add(k);
    if (f) keys.add('f:' + f);
    /* Время прихода события запоминаем тут же: по нему считается, сколько
       шёл шаг, — пока ответ пишется, другое времени у ленты нет. */
    if (p.live_time === undefined) p.live_time = Date.now();
    arr.push(p);
    n++;
  });
  return n;
}

/* Текст ответа из того же списка событий — тем же правилом, что в переписке:
   куски одного сообщения склеиваются, повторы отбрасываются. */
export function answerText(payloads) {
  const texts = {};
  const order = [];
  (payloads || []).forEach((p) => {
    if (!p || p.type !== 'text') return;
    const id = String((p.object === 'message' ? (p.id || p.msg_id) : (p.msg_id || p.id)) || 'text');
    const t = str(p.text);
    if (!t) return;
    if (texts[id] === undefined) { texts[id] = ''; order.push(id); }
    /* Повторно присланный кусок не удваиваем — склеиваем по общему месту. */
    if (p.delta === true) texts[id] = glueText(texts[id], t);
    else texts[id] = t.length >= texts[id].length ? t : texts[id];
  });
  const kept = keepTextIds(order, texts);
  const has = (id) => kept.indexOf(id) >= 0;
  return dropRepeats(order.filter(has).map((k) => str(texts[k])).join('\n\n')).replace(/\n{3,}/g, '\n\n').trim();
}

/* Лента шагов и текст из одного списка событий. Живому ответу передаём
   live: true — тогда длительность шагов считается по часам браузера. */
export function deriveAnswer(events, opts) {
  const list = (events || []).filter((p) => p && typeof p === 'object' && p.type);
  const st = ingestStepsPayloads(null, list, { live: !!(opts && opts.live), now: Date.now() });
  return { steps: stepsEmpty(st) ? null : st, text: answerText(list) };
}

/* Частые английские обороты службы → короткое русское название.
   Порядок важен: сначала более конкретные правила. */
const PHRASES = [
  [/^execute\s+(?:a\s+|an\s+)?(?:secure\s+)?file\s+transfer/i, 'Защищённая передача файла'],
  [/^execute\s+(?:a\s+|an\s+)?series\s+of\s+/i, 'Серия команд в оболочке'],
  [/^execute\s+(?:a\s+|an\s+)?remote\s+(?:shell\s+)?command/i, 'Команда на удалённом сервере'],
  [/^execute\s+(?:an\s+)?ssh\s+command/i, 'Команда по SSH'],
  [/^execute\s+(?:a\s+|an\s+)?shell\s+command/i, 'Выполнение команды в оболочке'],
  [/^execute\s+(?:a\s+|an\s+)?command/i, 'Выполнение команды'],
  [/^connect(?:ing)?\s+to\s+(?:a\s+|the\s+)?(?:remote\s+)?server/i, 'Подключение к серверу'],
  [/^connect(?:ing)?/i, 'Подключение'],
  [/^conduct\s+(?:a\s+)?(?:web\s+)?search/i, 'Поиск в интернете'],
  [/^search(?:ing)?\s+(?:the\s+)?(?:web|internet)/i, 'Поиск в интернете'],
  [/^search/i, 'Поиск в интернете'],
  [/^browse/i, 'Просмотр страниц'],
  [/^read(?:ing)?\s+(?:a\s+|the\s+)?file/i, 'Чтение файла'],
  [/^read(?:ing)?\s+/i, 'Чтение'],
  [/^writ(?:e|ing)\s+(?:a\s+|an\s+|the\s+)?(?:python\s+|bash\s+|shell\s+)?script/i, 'Написание скрипта'],
  [/^writ(?:e|ing)\s+(?:a\s+|an\s+|the\s+)?(?:html|css|js|javascript|python|json)/i, 'Написание кода'],
  [/^writ(?:e|ing)\s+/i, 'Запись файла'],
  [/^wrote\s+(?:a\s+|an\s+|the\s+)?(?:python\s+|bash\s+)?script/i, 'Написание скрипта'],
  [/^wrote\s+/i, 'Запись'],
  [/^written\s+/i, 'Запись'],
  [/^creat(?:e|ing)\s+(?:a\s+|an\s+|the\s+)?director/i, 'Создание папки'],
  [/^creat(?:e|ing)\s+/i, 'Создание файла'],
  [/^chang(?:e|ing)\s+director/i, 'Работа с файлами'],
  [/^navigat(?:e|ing)\s+(?:to\s+)?(?:a\s+|the\s+)?director/i, 'Работа с файлами'],
  [/^list(?:ing)?\s+/i, 'Просмотр папки'],
  [/^extract(?:ion|ing)?\s+(?:of\s+)?/i, 'Извлечение данных'],
  [/^replac(?:e|ing)/i, 'Замена'],
  [/^manag(?:e|ing)/i, 'Управление файлами'],
  [/^download(?:ing)?/i, 'Скачивание'],
  [/^upload(?:ing)?/i, 'Загрузка'],
  [/^send(?:ing)?\s+/i, 'Отправка'],
  [/^(?:show|display)(?:ing)?\s+/i, 'Показ'],
  [/^analy[sz](?:e|ing|is)/i, 'Анализ'],
  [/^investigat(?:e|ing)/i, 'Анализ'],
  [/^debugg?(?:ing)?/i, 'Отладка'],
  [/^test(?:ing)?\s+/i, 'Проверка'],
  [/^verif(?:y|ying|ied|ication)/i, 'Проверка'],
  [/^confirm(?:ing)?/i, 'Проверка'],
  [/^check(?:ing)?\s+/i, 'Проверка'],
  [/^deploy(?:ment)?/i, 'Развёртывание'],
  [/^deliver(?:ing|ables)?/i, 'Отправка файлов'],
  [/^packag(?:e|ing)/i, 'Сборка архива'],
  [/^compress(?:ing)?/i, 'Сжатие'],
  [/^improv(?:e|ing|ement)/i, 'Улучшение'],
  [/^fix(?:ing)?\s+/i, 'Исправление'],
  [/^updat(?:e|ing)/i, 'Обновление'],
  [/^implement(?:ed|ing|ation)?/i, 'Реализация'],
  [/^develop(?:ed|ing|ment)?/i, 'Разработка'],
  [/^continu(?:e|ing)/i, 'Продолжение работы'],
  [/^progress/i, 'Продолжение работы'],
  [/^generat(?:e|ing)/i, 'Создание'],
  [/^build(?:ing)?/i, 'Сборка'],
  [/^run\s+/i, 'Запуск команды'],
  [/^install(?:ed|ing)?/i, 'Установка'],
  [/^process(?:ing)?\s+/i, 'Обработка'],
  [/^handling\s+/i, 'Обработка'],
  [/^clarif(?:y|ying)/i, 'Уточнение'],
  [/^resolv(?:e|ing)/i, 'Определение адреса'],
  [/^count(?:ing)?\s+/i, 'Подсчёт'],
  [/^navigat(?:e|ing)/i, 'Переход'],
  [/^obtain(?:ing)?\s+|^retriev(?:e|ing)/i, 'Получение данных'],
  [/^assist(?:ing)?|^help(?:ing)?/i, 'Помощь'],
  [/^prepar(?:e|ing)\s+/i, 'Подготовка'],
  [/^document(?:ing)?\s+/i, 'Документирование'],
  [/^stor(?:e|ing)\s+/i, 'Хранение'],
  [/^add(?:ing)?\s+/i, 'Добавление'],
  [/^crop(?:ped|ping)?\s+/i, 'Обрезка изображения'],
  [/^modif(?:y|ying)/i, 'Изменение'],
  [/^remov(?:e|ing)|^delet(?:e|ing)/i, 'Удаление'],
  [/^mov(?:e|ing)\s+|^cop(?:y|ying)\s+/i, 'Копирование'],
  [/^underst(?:and|ood)/i, 'Разбор'],
  [/^review(?:ing)?/i, 'Просмотр'],
  [/^redesign(?:ing)?/i, 'Переработка'],
  [/^rewrit(?:e|ing)/i, 'Переработка'],
  [/^gather(?:ing)?/i, 'Сбор данных'],
  [/^collect(?:ing)?/i, 'Сбор данных'],
  [/^append(?:ing)?/i, 'Дозапись файла'],
  [/^bypass(?:ing)?/i, 'Обход защиты'],
  [/^prefetch(?:ing)?/i, 'Предзагрузка'],
  [/^inspect(?:ing)?/i, 'Проверка'],
  [/^explor(?:e|ing)/i, 'Изучение'],
  [/^exam(?:ine|ining)/i, 'Изучение'],
  [/^conduct\s+(?:an?\s+)?image\s+search/i, 'Поиск изображений']
];

/* Названия без ведущего глагола («Chat Page Improvements», «Login Process
   Analysis» и т. п.): разбираем по ключевому слову. Идём после глаголов. */
const NOUNS = [
  [/improvement|enhancement|adjust/i, 'Доработка'],
  [/implement/i, 'Реализация'],
  [/analysis|investigation|inquiry/i, 'Анализ'],
  [/issue|problem|bug/i, 'Разбор проблемы'],
  [/request/i, 'Запрос'],
  [/\bplan\b|planning/i, 'План'],
  [/progress|ongoing|in progress|continuing/i, 'Продолжение работы'],
  [/status/i, 'Состояние'],
  [/comparison|comparing/i, 'Сравнение'],
  [/verification|checking|quality|\bcheck\b/i, 'Проверка'],
  [/development|building/i, 'Разработка'],
  [/generation/i, 'Создание'],
  [/extraction/i, 'Извлечение данных'],
  [/concern|risk|branding/i, 'Риски'],
  [/possibilit/i, 'Возможности'],
  [/configuration|config|setup|settings/i, 'Настройка'],
  [/redesign|rewrite|refactor/i, 'Переработка'],
  [/login|authentication|credentials|password/i, 'Вход в аккаунт'],
  [/probe|diagnostic|reconnaissance/i, 'Диагностика'],
  [/prefetch|preloading|preload/i, 'Предзагрузка'],
  [/screenshot/i, 'Снимки экрана'],
  [/streaming|stream/i, 'Потоковая передача'],
  [/icon|image|picture/i, 'Изображения'],
  [/theme|styling|style|css/i, 'Оформление'],
  [/protocol|api/i, 'Работа с протоколом'],
  [/deploy|deployment/i, 'Развёртывание'],
  [/userscript|script/i, 'Скрипт'],
  [/chat|dialog|message|history/i, 'Работа с чатом'],
  [/server|remote|ssh/i, 'Работа с сервером'],
  [/file|directory|folder|archive|zip/i, 'Работа с файлами'],
  [/account|user/i, 'Работа с аккаунтом'],
  [/frontend|client|interface|page|ui/i, 'Работа над интерфейсом'],
  [/test|testing/i, 'Проверка'],
  [/backend/i, 'Работа с сервером']
];

/* Перевести частый английский оборот службы в короткое русское название.
   Если строка уже по-русски (или непонятна) — возвращаем пусто, тогда
   показываем её как есть. */
export function ruPhrase(t) {
  const s = str(t).trim();
  if (!s) return '';
  if (/[А-Яа-яЁё]/.test(s)) return '';                 /* уже по-русски */
  if (/[\u4e00-\u9fff]/.test(s)) return /处理|操作/.test(s) ? 'Обработка' : '';
  for (let i = 0; i < PHRASES.length; i++) {
    if (PHRASES[i][0].test(s)) return PHRASES[i][1];
  }
  for (let i = 0; i < NOUNS.length; i++) {
    if (NOUNS[i][0].test(s)) return NOUNS[i][1];
  }
  return '';
}

/* Короткое название шага для показа. lang='orig' — как прислал сервис
   (обычно по-английски), иначе — наше русское название. */
export function stepTitle(s, lang) {
  if (!s) return '';
  const orig = str(s.title);
  const ru = str(s.label);
  const fb = s.kind === 'reasoning' ? 'Размышление' : (s.name ? 'Обращение: ' + s.name : 'Шаг');
  if (lang === 'orig') return orig || ru || fb;
  if (ru) return ru;
  /* Английскую фразу службы в русском виде переводим в короткое название;
     сама фраза остаётся тонкой строкой ниже. */
  const tr = ruPhrase(orig);
  if (tr) return tr;
  if (s.kind === 'reasoning') return fb;
  return orig || fb;
}

/* Название «с другой стороны» — чтобы показать его тонкой строкой рядом. */
export function stepAlt(s, lang) {
  if (!s) return '';
  const orig = str(s.title);
  const ru = str(s.label);
  const main = stepTitle(s, lang);
  const other = lang === 'orig' ? ru : orig;
  return other && other !== main ? other : '';
}

/* Компактный слепок ленты для хранения. */
function slimItem(s) {
  const src = s || {};
  const d = src.d || {};
  const o = {
    kind: (src.kind === 'reasoning' ? 'reasoning' : (src.kind === 'note' ? 'note' : 'tool')),
    callId: str(src.callId).slice(0, 80),
    msgId: str(src.msgId).slice(0, 80),
    at: num(src.at) | 0,
    len: num(src.len) | 0,
    name: str(src.name).slice(0, 80),
    label: str(src.label).slice(0, CAP.label),
    title: str(src.title).slice(0, CAP.title),
    text: str(src.text).slice(0, CAP.text),
    done: !!src.done,
    secs: num(src.secs)
  };
  const dd = {};
  if (d.path) dd.path = str(d.path).slice(0, CAP.path);
  if (d.name) dd.name = str(d.name).slice(0, CAP.name);
  if (d.command) dd.command = str(d.command).slice(0, CAP.command);
  if (d.content) dd.content = str(d.content).slice(0, CAP.content);
  if (d.out) dd.out = str(d.out).slice(0, CAP.out);
  if (d.query) dd.query = str(d.query).slice(0, CAP.query);
  if (d.url) dd.url = str(d.url).slice(0, CAP.url);
  if (d.question) dd.question = str(d.question).slice(0, CAP.question);
  if (d.source) dd.source = str(d.source).slice(0, 40);
  if (d.model) dd.model = str(d.model).slice(0, 60);
  if (d.ranges) dd.ranges = str(d.ranges).slice(0, 80);
  if (num(d.count)) dd.count = num(d.count);
  if (num(d.lines)) dd.lines = num(d.lines);
  if (num(d.length)) dd.length = num(d.length);
  if (d.code !== undefined) dd.code = num(d.code);
  if (d.ok !== undefined) dd.ok = !!d.ok;
  if (d.blocked) dd.blocked = true;
  if (d.guard) dd.guard = true;
  if (d.truncated) dd.truncated = true;
  if (d.oversized) dd.oversized = true;
  if (d.await) dd.await = true;
  if (hasList(d.imgs)) dd.imgs = d.imgs.slice(0, 12).map((u) => str(u).slice(0, CAP.url));
  if (hasList(d.art)) dd.art = d.art.slice(0, 12).map((u) => str(u).slice(0, CAP.url));
  if (hasList(d.urls)) dd.urls = d.urls.slice(0, 10).map((u) => str(u).slice(0, CAP.url));
  if (hasList(d.ask)) dd.ask = d.ask.slice(0, 6).map((q) => str(q).slice(0, 300));
  if (hasList(d.repl)) dd.repl = d.repl.slice(0, 20).map((r) => ({ old: str(r.old).slice(0, 400), neu: str(r.neu).slice(0, 400) }));
  o.d = dd;
  return o;
}

function hasList(v) { return Array.isArray(v) && v.length > 0; }

/* Счёт токенов в сохранённом виде: только числа и название модели. */
function slimTok(t) {
  if (!t || typeof t !== 'object') return null;
  const o = { p: num(t.p) | 0, c: num(t.c) | 0, r: num(t.r) | 0, t: num(t.t) | 0, n: num(t.n) | 0, k: num(t.k) | 0 };
  if (t.m) o.m = str(t.m).slice(0, 80);
  return (o.t || o.p || o.c) ? o : null;
}

export function slimSteps(st) {
  if (!st) return null;
  const brk = {};
  Object.keys(st.toolBreak || {}).slice(0, 20).forEach((k) => { brk[str(k).slice(0, 40)] = num(st.toolBreak[k]); });
  if (st.parts && st.parts.length) {
    return {
      title: str(st.title).slice(0, CAP.title),
      chatTitle: str(st.chatTitle).slice(0, CAP.title),
      active: !!st.active,
      done: !!st.done,
      secs: num(st.secs),
      tools: num(st.tools),
      toolBreak: brk,
      tok: slimTok(st.tok),
      parts: st.parts.slice(0, 40).map((g) => ({
        at: Math.max(0, num(g.at) | 0),
        title: str(g.title).slice(0, CAP.title),
        items: (g.items || []).slice(0, 60).map(slimItem)
      }))
    };
  }
  /* Запасной путь: старые слепки без групп. */
  if (st.active || (st.items && st.items.length)) {
    return {
      title: str(st.title).slice(0, CAP.title),
      chatTitle: str(st.chatTitle).slice(0, CAP.title),
      active: !!st.active,
      done: !!st.done,
      secs: num(st.secs),
      tools: num(st.tools),
      toolBreak: brk,
      tok: slimTok(st.tok),
      items: (st.items || []).slice(0, 40).map(slimItem)
    };
  }
  return null;
}

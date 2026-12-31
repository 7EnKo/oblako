/* ============================================================
   Разбор ответа ИИ-агента: текст и вложения (картинки, файлы).
   Логика один в один как в самом клиенте: сохранённый ответ — это
   поток строк-кусочков, из них собираются блоки текста и блоки файлов.
   ============================================================ */

/* Вид вложения определяем по типу файла — те же правила, что у сайта. */
export function mediaOf(files) {
  const kinds = new Set();
  (files || []).forEach((f) => kinds.add(kindOf(f)));
  if (kinds.size === 1) return kinds.values().next().value;
  return kinds.size === 0 ? 'file' : 'mixed';
}

/* Одна строка ответа: либо сам кусочек, либо он же внутри обёртки. */
function linePayload(line) {
  let s = String(line || '').trim();
  if (!s) return null;
  if (s.indexOf('data:') === 0) s = s.slice(5).trim();
  let outer;
  try { outer = JSON.parse(s); } catch (e) { return null; }
  if (!outer || typeof outer !== 'object') return null;
  if (outer.type && (outer.status || outer.object) && !('result' in outer)) return outer;
  const et = outer.event_type !== undefined ? outer.event_type
    : (outer.data && typeof outer.data === 'object' ? outer.data.event_type : undefined);
  if (!(et === undefined || et === null || Number(et) === 2)) return null;
  let inner = ('result' in outer) ? outer.result : (outer.data && typeof outer.data === 'object' ? outer.data.result : undefined);
  if (typeof inner === 'string') {
    try { inner = JSON.parse(inner); } catch (e) { return null; }
  }
  return (inner && typeof inner === 'object') ? inner : null;
}

/* Вложения одного события-ответа. Как в клиенте: файлы лежат в metadata
   (поле files или file_details), рядом — общий вид доставки; промежуточные
   служебные выгрузки не показываем. */
export function fileGroupsFromEvent(p) {
  if (!p || typeof p !== 'object') return [];
  const cands = [p.metadata, p.data, p.output].filter((x) => x && typeof x === 'object');
  let list = [];
  let groupDelivery = '';
  for (const c of cands) {
    const boxes = [c, c.result, c.data].filter((x) => x && typeof x === 'object');
    for (const box of boxes) {
      const files = box.files || box.file_details || null;
      if (Array.isArray(files) && files.length) {
        list = files;
        groupDelivery = typeof box.delivery_type === 'string' ? box.delivery_type : groupDelivery;
        break;
      }
    }
    if (list.length) break;
  }
  if (!Array.isArray(list) || !list.length) return [];
  /* Показываем ровно те файлы, что перечислены в ответе, — как это делает
     сам клиент. Раньше служебные выгрузки агента (delivery_type
     «intermediate») скрывались, и от присланной пачки файлов оставался
     виден только один — теперь видны все. */
  const shown = list.filter((f) => !!f);
  return shown.length ? [{ files: shown, media: mediaOf(shown), delivery: groupDelivery }] : [];
}

/* Из строк ответа получаем текст и вложения. Промежуточные файлы агента
   (служебные выгрузки) сайт не показывает — не показываем и мы. */
/* Служба отмечает конец ответа отдельной строкой-итогом. Пока такой отметки
   нет, файл ответа ещё пишется: по ней и видно, что ответ действительно
   готов, а не «пока всё, что успело записаться». */
function endMark(line) {
  let s = String(line || '').trim();
  if (s.indexOf('data:') === 0) s = s.slice(5).trim();
  if (!s) return false;
  let o;
  try { o = JSON.parse(s); } catch (e) { return false; }
  const box = (o && o.object === 'response') ? o
    : (o && o.data && typeof o.data === 'object' && o.data.object === 'response' ? o.data : null);
  return !!(box && String(box.status || '') === 'completed');
}

/* Тот же признак, но у уже разобранного события: строка может быть обёрткой,
   а сам итог ответа лежать внутри неё. */
function isEndMark(p) {
  return !!(p && typeof p === 'object'
    && String(p.object || p.type || '') === 'response'
    && String(p.status || '') === 'completed');
}

/* Служба иногда присылает один и тот же кусок ответа дважды — под разными
   номерами сообщения (видно и в ленте шагов, и в тексте). Второй такой кусок
   не показываем: иначе он двоился. Полный повтор и «огрызок» прежнего куска
   считаем одним и тем же. */
export function keepTextIds(order, texts) {
  const out = [];
  for (let i = 0; i < (order || []).length; i++) {
    const k = order[i];
    const t = String(texts[k] || '');
    const tt = t.trim();
    if (tt.length < 12) { out.push(k); continue; }
    let dup = false;
    for (let j = out.length - 1; j >= 0; j--) {
      const prev = String(texts[out[j]] || '');
      const pt = prev.trim();
      if (prev === t) { dup = true; break; }
      if (pt.length >= tt.length && prev.indexOf(tt) >= 0) { dup = true; break; }
      if (tt.length > pt.length && pt.length >= 12 && t.indexOf(pt) >= 0) { out.splice(j, 1); }
    }
    if (!dup) out.push(k);
  }
  return out;
}

/* Служба иногда присылает один и тот же абзац ответа внутри одного куска.
   Такой повтор не показываем: иначе он двоился в переписке. Правило одно и
   то же и при разборе текста, и при восстановлении ленты шагов — поэтому
   места блоков размышления остаются на своих местах. */
export function dropRepeats(text) {
  const parts = String(text || '').split('\n\n');
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const cur = parts[i];
    const prev = out.length ? out[out.length - 1] : '';
    if (prev && cur.trim() && cur.trim() === prev.trim()) continue;
    out.push(cur);
  }
  return out.join('\n\n');
}

export function parseAnswer(raw) {
  const texts = {};
  const order = [];
  const groups = [];
  const payloads = [];
  let done = false;
  String(raw || '').split('\n').forEach((line) => {
    const p = linePayload(line);
    if (!p) { if (!done && endMark(line)) done = true; return; }
    if (!done && isEndMark(p)) done = true;
    /* Все содержательные события собираем: из них строится лента шагов.
       Общий снимок ответа приходит без имени вида — в нём сразу все части
       ответа, в том числе счёт токенов; без имени он бы терялся. */
    if (typeof p.type === 'string' && p.type) payloads.push(p);
    else if (!p.type && Array.isArray(p.output)) payloads.push(Object.assign({}, p, { type: 'answer_snapshot' }));
    if (p.type === 'text') {
      const id = (p.object === 'message' ? (p.id || p.msg_id) : (p.msg_id || p.id)) || 'text';
      const t = typeof p.text === 'string' ? p.text : '';
      if (!t) return;
      if (texts[id] === undefined) { texts[id] = ''; order.push(id); }
      if (p.delta === true) texts[id] += t;
      else if (t.length > texts[id].length) texts[id] = t;
      return;
    }
    if (p.type === 'file' && (p.status === 'completed' || !p.status)) {
      if (!(p.id || p.msg_id)) return;
      fileGroupsFromEvent(p).forEach((g) => groups.push(g));
    }
  });
  /* done — файл ответа дописан службой: это единственная надёжная примета
     готового ответа, потому что текст в файле появляется задолго до конца. */
  const kept = keepTextIds(order, texts);
  return { text: dropRepeats(kept.map((k) => texts[k]).join('\n\n')), groups: groups, payloads: payloads, done: done };
}

/* Действие для скачивания, как это делает сайт: картинки и видео — своим видом,
   звук — расширением, документы — номером своего вида. */
export function toTypeOf(f) {
  const ext = extOf(f);
  const s = [f && f.file_type_ext, f && f.file_type].filter(Boolean).join(' ').toLowerCase();
  if (/image|png|jpe?g|gif|svg|webp|bmp/.test(s)) return 'image';
  if (/video|mp4|mov|webm|mkv|avi/.test(s)) return 'video';
  /* У ваших вложений вид часто не подписан — смотрим на расширение имени,
     иначе картинка уходила службе как «png» и ссылки на неё не было. */
  if (/^(png|jpe?g|jpg|gif|svg|webp|bmp|ico|heic|heif)$/.test(ext)) return 'image';
  if (/^(mp4|mov|webm|mkv|avi|m4v)$/.test(ext)) return 'video';
  if (/^(mp3|wav|m4a|ogg|flac|aac|opus)$/.test(ext)) return 'audio';
  const table = {
    pdf: 2, doc: 0, docx: 1, txt: 3, md: 4, ppt: 5, pptx: 6, html: 7,
    xls: 8, xlsx: 8, csv: 8, wps: 12,
    mp3: 10, wav: 10, m4a: 10, ogg: 10, flac: 10, aac: 10,
    mp4: 11, mov: 11, webm: 11, mkv: 11, avi: 11,
    py: 9, js: 9, ts: 9, json: 9, xml: 9, sql: 9, sh: 9, c: 9, cpp: 9, java: 9
  };
  if (table[ext] !== undefined) return table[ext];
  return ext || 0;
}

/* Вид одного вложения. Если тип не подписан, смотрим на расширение имени:
   иначе одна и та же картинка попадала сразу в список файлов и в галерею. */
export function kindOf(f) {
  const s = [f && f.file_type_ext, f && f.file_type, f && f.ext, f && f.content_type]
    .filter(Boolean).join(' ').toLowerCase();
  if (/image|png|jpe?g|gif|svg|webp|bmp/.test(s)) return 'image';
  if (/video|mp4|mov|webm|mkv|avi/.test(s)) return 'video';
  if (/audio|mp3|wav|m4a|ogg|flac/.test(s)) return 'audio';
  const all = [f && f.file_type_ext, f && f.file_type, f && f.ext, f && f.content_type]
    .filter(Boolean).join(' ').toLowerCase();
  if (/image|png|jpe?g|gif|svg|webp|bmp/.test(all)) return 'image';
  if (/video|mp4|mov|webm|mkv|avi/.test(all)) return 'video';
  if (/audio|mp3|wav|m4a|ogg|flac/.test(all)) return 'audio';
  const ext = extOf(f);
  if (/^(png|jpe?g|jpg|gif|svg|webp|bmp|ico|heic|heif)$/.test(ext)) return 'image';
  if (/^(mp4|mov|webm|mkv|avi|m4v)$/.test(ext)) return 'video';
  if (/^(mp3|wav|m4a|ogg|flac|aac|opus)$/.test(ext)) return 'audio';
  return 'file';
}

/* Опознавательные признаки файла: по ним узнаём один и тот же файл, даже
   когда в одном событии он назван номером, а в другом — адресом или именем. */
function fileKeys(f) {
  const keys = [];
  const push = (v) => { const s = String(v === undefined || v === null ? '' : v).trim().toLowerCase(); if (s) keys.push(s); };
  push(f.doc_id); push(f.raw_docid); push(f.db_doc_id);
  const u = String(f.url || f.preview || '').split('?')[0].toLowerCase();
  if (u) { keys.push(u); const base = u.split('/').filter(Boolean).pop(); if (base) push('n:' + base); }
  /* Имя берём ЦЕЛИКОМ, вместе с расширением. Раньше в опознавательные
     признаки попадало ещё и «имя без расширения» — и два разных файла с общей
     основой («Отчёт.docx» и «Отчёт.xlsx») считались одним и тем же: второй
     молча пропадал из выдачи, хотя в официальном клиенте виден. Из-за этого,
     в частности, не показывались документы .docx с той же основой названия,
     что и другой присланный файл. */
  if (!String(f.doc_id || f.raw_docid || f.db_doc_id || '').trim() && !u) {
    const name = String(f.filename || f.title || f.doc_name || f.name || '').trim().toLowerCase();
    if (name) push('n:' + name);
  }
  return keys;
}

/* Оставляем каждый файл в единственном экземпляре — и внутри одной выдачи,
   и между всеми блоками сразу. Так один и тот же файл не задваивается. */
export function dedupeGroups(groups) {
  const seen = Object.create(null);
  const out = [];
  (groups || []).forEach((g) => {
    const files = [];
    (g && g.files ? g.files : []).forEach((f) => {
      if (!f) return;
      const keys = fileKeys(f);
      if (keys.length && keys.some((k) => seen[k])) return;
      keys.forEach((k) => { seen[k] = 1; });
      files.push(f);
    });
    if (files.length) out.push(Object.assign({}, g, { files: files }));
  });
  return out;
}

/* Сайт показывает вложения одного ответа вместе: картинки — одной сеткой,
   документы — одним списком. Собираем так же, сохраняя порядок появления. */
export function mergeFiles(groups) {
  const buckets = [];
  const seen = Object.create(null);
  (groups || []).forEach((g) => {
    (g.files || []).forEach((f) => {
      if (!f) return;
      const keys = fileKeys(f);
      if (keys.length && keys.some((k) => seen[k])) return;
      keys.forEach((k) => { seen[k] = 1; });
      const kind = kindOf(f);
      let b = buckets.filter((x) => x.media === kind)[0];
      if (!b) { b = { media: kind, files: [] }; buckets.push(b); }
      b.files.push(f);
    });
  });
  return buckets.filter((b) => b.files.length);
}

const CT_EXT = {
  'application/pdf': 'pdf', 'application/zip': 'zip', 'application/x-zip-compressed': 'zip',
  'application/x-rar-compressed': 'rar', 'application/x-7z-compressed': '7z',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/bmp': 'bmp', 'image/svg+xml': 'svg',
  'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'text/html': 'html',
  'application/json': 'json', 'application/xml': 'xml',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.ms-excel': 'xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx'
};

/* Вид файла: сначала короткое имя вида, потом тип содержимого, потом имя файла. */
/* Расширение берём из имени файла: его и видит человек в карточке. Служебная
   подпись вида нередко расходится с именем — у обычного .tar служба писала «gz»,
   и карточка показывала «GZ» у файла с именем .tar. Подпись вида и вид
   содержимого — запасной путь, когда в имени расширения нет. */
export function extOf(f) {
  const name = String((f && (f.filename || f.title || f.doc_name)) || '');
  const d = name.lastIndexOf('.');
  if (d > 0) {
    const e = name.slice(d + 1).toLowerCase().replace(/[^a-z0-9]/g, '');
    /* Только буквенное расширение: у снимков экрана в имени есть время
       («… 15.55.02»), и его хвост нельзя выдавать за расширение. */
    if (e && e.length <= 5 && /[a-z]/.test(e)) return e;
  }
  const t = String((f && (f.file_type || f.ext)) || '').replace(/^\./, '').toLowerCase();
  if (t && t.indexOf('/') < 0) return t;
  const ct = String((f && f.content_type) || '').toLowerCase();
  if (CT_EXT[ct]) return CT_EXT[ct];
  if (ct && ct.indexOf('/') < 0 && ct.length <= 5) return ct;
  const m = ct.match(/\/([a-z0-9.+-]+)$/);
  return m ? m[1].replace('x-', '') : '';
}

export function sizeText(v) {
  const n = Number(v || 0);
  if (!n) return '';
  const units = ['Б', 'КБ', 'МБ', 'ГБ'];
  let i = 0; let x = n;
  while (x >= 1024 && i < units.length - 1) { x = x / 1024; i++; }
  return (x >= 10 || i === 0 ? Math.round(x) : x.toFixed(1)) + ' ' + units[i];
}

/* Признак служебного повтора у службы: имя без расширения и само расширение.
   По нему узнаём, что перед нами та же самая выгрузка, названная по-другому. */
export function nameKeyOf(f) {
  const all = String((f && (f.filename || f.title || f.doc_name || f.name)) || '').trim().toLowerCase();
  const dot = all.lastIndexOf('.');
  const base = dot > 0 ? all.slice(0, dot) : all;
  let ext = dot > 0 ? all.slice(dot + 1) : '';
  if (!ext) {
    const m = String((f && (f.url || f.preview)) || '').split('?')[0].toLowerCase().match(/\.([a-z0-9]{1,6})$/);
    if (m) ext = m[1];
  }
  return base ? base + ':' + ext : '';
}

/* «Без повторов»: служебную строку показываем только тогда, когда обычной
   записи того же файла в выдаче нет. Так один и тот же файл не задваивается. */
export function withoutCopies(blocks) {
  const seen = Object.create(null);
  (blocks || []).forEach((b) => {
    (b && b.files || []).forEach((f) => {
      if (isIntermediate(f)) return;
      const k = nameKeyOf(f);
      if (k) seen[k] = 1;
    });
  });
  const out = [];
  (blocks || []).forEach((b) => {
    const files = (b && b.files || []).filter((f) => {
      if (!isIntermediate(f)) return true;
      const k = nameKeyOf(f);
      return !(k && seen[k]);
    });
    if (files.length) out.push(Object.assign({}, b, { files: files }));
  });
  return out;
}

/* Две выдачи сразу: то, что ответ правда приложил к беседе, и служебные
   выгрузки агента. Служба помечает служебные словом «intermediate»; всё
   остальное — настоящие вложения ответа. Возвращаем их порознь, чтобы
   служебное уходило отдельным списком под приложенными файлами.
   dropCopies — режим «без повторов»: служебную строку не показываем, если
   файл с таким же именем уже есть среди приложенных (это тот же файл,
   названный службой второй раз). */
export function splitAttachments(blocks, dropCopies) {
  const real = [];
  const svc = [];
  (blocks || []).forEach((b) => {
    const rf = (b && b.files || []).filter((f) => !isIntermediate(f));
    const sf = (b && b.files || []).filter((f) => isIntermediate(f));
    if (rf.length) real.push(Object.assign({}, b, { files: rf }));
    if (sf.length) svc.push(Object.assign({}, b, { files: sf }));
  });
  const main = mergeFiles(real);
  const taken = Object.create(null);
  if (dropCopies) {
    main.forEach((b) => (b.files || []).forEach((f) => { const k = nameKeyOf(f); if (k) taken[k] = 1; }));
  }
  const service = [];
  mergeFiles(svc).forEach((b) => {
    (b.files || []).forEach((f) => {
      const k = nameKeyOf(f);
      if (dropCopies && k) {
        if (taken[k]) return;
        taken[k] = 1;
      }
      service.push(f);
    });
  });
  return { main: main, service: service };
}

/* «Как в оригинале»: показываем строки так, как их перечислила служба —
   вид файла берём из её собственного описания, служебные строки оставляем. */
export function originalsOf(blocks, attachments) {
  const own = (attachments || []).filter((a) => a && String(a.content_type || '').trim());
  if (!own.length) return blocks;
  const baseOf = (f) => String((f && (f.filename || f.title || f.doc_name || f.name)) || '')
    .trim().toLowerCase().replace(/\.[a-z0-9]{1,6}$/, '');
  const pick = (f) => {
    const id = String((f && f.doc_id) || '').trim();
    if (id) {
      const hit = own.filter((a) => String(a.doc_id || '').trim() === id)[0];
      if (hit) return hit;
    }
    const b = baseOf(f);
    return (b && own.filter((a) => baseOf(a) === b)[0]) || null;
  };
  return (blocks || []).map((g) => {
    const files = (g && g.files || []).map((f) => {
      const hit = pick(f);
      if (!hit) return f;
      const ct = String(hit.content_type || '').toLowerCase();
      if (!ct) return f;
      const out = Object.assign({}, f);
      /* Признак служебной выгрузки переносим: иначе в режиме «как в
         оригинале» служебные файлы теряли пометку и вставали в общий
         перечень, как будто их приложил ответ. */
      if (isIntermediate(f)) out.intermediate = true;
      out.content_type = ct;
      out.ext = '';
      out.file_type = '';
      out.file_type_ext = '';
      if (hit.title) out.title = hit.title;
      if (!out.ctime && hit.ctime) out.ctime = hit.ctime;
      return out;
    });
    return Object.assign({}, g, { files: files });
  }).filter((g) => (g && g.files || []).length);
}

/* Служебная выгрузка агента: служба помечает её словом «intermediate». */
export function isIntermediate(f) {
  const a = String((f && f.file_type_ext) || '').toLowerCase();
  const b = String((f && f.stage) || '').toLowerCase();
  /* В списке беседы у служебной выгрузки стоит свой отдельный признак — он
     означает то же самое: файл к ответу не приложен. Без него такие файлы
     до чтения описания ответа попадали в общий перечень вложений. */
  return a === 'intermediate' || b === 'intermediate' || !!(f && f.intermediate);
}

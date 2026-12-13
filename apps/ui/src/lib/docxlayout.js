/* ============================================================
   Оформление абзацев и знаков прямо из файла Word.

   Упрощённый преобразователь отдаёт смысловую разметку (заголовки, списки,
   жирный и курсив), но всё, что касается вида, теряет. Поэтому читаем из
   самого файла выравнивание, отступы и интервалы абзацев, цвет, размер и
   шрифт текста, размеры картинок, разрывы страниц — и накладываем это на
   готовую разметку: идём по абзацам документа и по абзацам разметки
   параллельно, сверяя тексты.

   Отдельно помечаем то, что преобразователь отбрасывает целиком: формулы,
   диаграммы и фигуры. Молча пропадать они не должны — и о них, и о каждом
   пропущенном месте говорим на экране.

   Работает на главном потоке: нужны распаковка архива и разбор XML
   (в фоновом потоке нет разбора XML, только сам преобразователь).
   ============================================================ */
import JSZip from 'jszip';

const WNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

/* Текст формулы: он записан знаками самой формулы, и его можно показать
   вместо пропавшей картинки. */
function mathText(el) {
  const s = Array.prototype.slice.call(any(el, 't')).map((t) => t.textContent || '').join('').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > 40 ? s.slice(0, 40) + '…' : s;
}

/* Текст удалённой правки: он записан отдельно («delText»), обычным текстом
   документа он не является. */
function deletedText(el) {
  return Array.prototype.slice.call(any(el, 'delText'))
    .map((t) => t.textContent || '').join('').replace(/\s+/g, ' ').trim();
}

/* Твипы Word (1/1440 дюйма) → пиксели на экране; точка → пиксель. */
function px(tw) {
  const n = Number(tw);
  return n > 0 ? Math.round(n * 96 / 1440) : 0;
}
function pt2px(v) {
  const n = Number(v);
  return n > 0 ? Math.round(n * 96 / 72) : 0;
}
function any(el, name) {
  return el ? el.getElementsByTagNameNS('*', name) : [];
}
function num(v) {
  const n = Number(String(v == null ? '' : v).trim());
  return isFinite(n) ? n : 0;
}
function first(el, name) {
  if (!el) return null;
  const l = el.getElementsByTagNameNS(WNS, name);
  return l.length ? l[0] : null;
}
function attr(el, name) {
  if (!el) return '';
  return String(el.getAttributeNS(WNS, name) || el.getAttribute('w:' + name) || '');
}

/* Шестнадцатеричный цвет; почти чёрный не берём — это обычный текст Word,
   а в нашем тёмном оформлении обычному тексту положен свой цвет. */
function runColor(v) {
  const s = String(v || '').replace('#', '').toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(s)) return '';
  const r = parseInt(s.slice(0, 2), 16), g = parseInt(s.slice(2, 4), 16), b = parseInt(s.slice(4, 6), 16);
  const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  return lum < 0.2 ? '' : s;
}
function fillColor(v) {
  const s = String(v || '').replace('#', '').toUpperCase();
  if (!/^[0-9A-F]{6}$/.test(s) || s === 'FFFFFF') return '';
  return s;
}

/* Шрифт переносим только там, где он несёт смысл — моноширинный
   (код, таблицы значений). Остальные оставляем нашими. */
const MONO = /mono|consol|courier|menlo|lucida console|cascadia/i;

/* ============================================================
   1. Разбор абзацев: вид, отступы, интервалы, отрезки текста,
      размеры картинок и пометки о пропущенном.
   ============================================================ */

function runProps(r) {
  const pr = Array.prototype.slice.call(r.children).find((x) => x.localName === 'rPr');
  if (!pr) return null;
  const o = {};
  const c = first(pr, 'color');
  if (c) { const v = runColor(attr(c, 'val')); if (v) o.color = v; }
  const sz = first(pr, 'sz');
  if (sz) { const v = num(attr(sz, 'val')) / 2; if (v >= 6 && v <= 36) o.pt = v; }
  const f = first(pr, 'rFonts');
  if (f) {
    const nm = attr(f, 'ascii') || attr(f, 'hAnsi') || attr(f, 'cs');
    if (nm && MONO.test(nm)) o.font = nm;
  }
  const sh = first(pr, 'shd');
  if (sh) { const v = fillColor(attr(sh, 'fill')); if (v) o.bg = v; }
  return Object.keys(o).length ? o : null;
}

/* Картинка в новом формате: размеры лежат в «extent», в 1/9525 пикселя. */
function drawingInfo(el) {
  const ext = any(el, 'extent')[0];
  return {
    w: ext ? Math.round(num(ext.getAttribute('cx')) / 9525) : 0,
    h: ext ? Math.round(num(ext.getAttribute('cy')) / 9525) : 0,
    pic: any(el, 'pic').length > 0,
    chart: any(el, 'chart').length > 0,
    text: any(el, 'txbxContent').length > 0
  };
}

/* Картинка в старом формате: размеры записаны в оформлении фигуры, в точках. */
function pictInfo(el) {
  const sh = any(el, 'shape')[0] || any(el, 'rect')[0] || any(el, 'group')[0];
  const style = sh ? String(sh.getAttribute('style') || '') : '';
  const mw = /width:([\d.]+)pt/.exec(style);
  const mh = /height:([\d.]+)pt/.exec(style);
  return {
    w: mw ? pt2px(mw[1]) : 0,
    h: mh ? pt2px(mh[1]) : 0,
    pic: any(el, 'imagedata').length > 0,
    chart: false,
    text: any(el, 'txbxContent').length > 0
  };
}

/* Убираем лишние пробелы и запоминаем, где оказался каждый знак:
   это нужно, чтобы потом наложить оформление на те же места в разметке. */
function clean(raw) {
  const s = String(raw == null ? '' : raw).replace(/\u00a0/g, ' ');
  const map = new Array(s.length + 1);
  let out = '';
  let i = 0;
  while (i < s.length && /\s/.test(s[i])) { map[i] = 0; i++; }
  let space = false;
  for (; i < s.length; i++) {
    map[i] = out.length;
    const ch = s[i];
    if (/\s/.test(ch)) { if (!space) { out += ' '; space = true; } }
    else { out += ch; space = false; }
  }
  map[s.length] = out.length;
  let end = out.length;
  while (end > 0 && out[end - 1] === ' ') end--;
  for (let k = 0; k <= s.length; k++) if (map[k] > end) map[k] = end;
  /* Обратный переход: по месту в очищенном тексте — место в исходном.
     Нужен потому, что разметка и сам файл могут отличаться числом пробелов. */
  const back = new Array(end + 1);
  for (let k = 0; k <= s.length; k++) { const o = map[k]; if (o <= end) back[o] = k; }
  for (let o = 0; o <= end; o++) if (back[o] === undefined) back[o] = s.length;
  return { text: out.slice(0, end), map: map, back: back };
}

/* Тот же текст, но без знаков препинания — по нему сверяем абзацы,
   когда разметка добавила своё (например, пометку сноски). */
export function loose(s) {
  const t = String(s == null ? '' : s).toLowerCase();
  try { return t.replace(/[^\p{L}\p{N}]+/gu, ''); }
  catch (e) { return t.replace(/[^a-zа-яё0-9]+/gi, ''); }
}

export { clean };

function paraUnit(p, units, ctx) {
  const pr = Array.prototype.slice.call(p.children).find((x) => x.localName === 'pPr');
  const u = { t: 'p', text: '', loose: '', jc: '', left: 0, first: 0, before: 0, after: 0, line: 0, br: false, segs: [], marks: [], imgs: [] };
  if (pr) {
    const jc = first(pr, 'jc');
    if (jc) u.jc = attr(jc, 'val');
    const ind = first(pr, 'ind');
    if (ind) {
      u.left = px(attr(ind, 'left') || attr(ind, 'start'));
      u.first = px(attr(ind, 'firstLine')) - px(attr(ind, 'hanging'));
    }
    const sp = first(pr, 'spacing');
    if (sp) {
      u.before = px(attr(sp, 'before'));
      u.after = px(attr(sp, 'after'));
      const ln = num(attr(sp, 'line'));
      if (ln > 0) u.line = Math.round((ln / 240) * 100) / 100;
    }
    if (first(pr, 'pageBreakBefore')) u.br = true;
  }
  const raw = [];
  const segs = [];
  const marks = [];
  const imgs = [];
  const boxes = [];
  const text = () => raw.join('');
  const skipped = (kind, label, el) => {
    ctx[kind] = (ctx[kind] || 0) + 1;
    const extra = el && kind === 'math' ? mathText(el) : '';
    marks.push({ at: text().length, kind: 'note', text: extra ? label + ': ' + extra : label });
  };
  /* Картинку показываем своим размером; формулы, диаграммы и фигуры
     преобразователь отбрасывает — отмечаем их место. */
  const object = (el, old) => {
    const info = old ? pictInfo(el) : drawingInfo(el);
    if (info.pic) {
      if (info.w && info.h) imgs.push({ w: info.w, h: info.h });
      return;
    }
    if (info.chart) { skipped('chart', 'диаграмма'); return; }
    /* Рамка с текстом: сам текст на месте, теряется только рамка. */
    if (info.text) return;
    skipped('shape', 'фигура');
  };
  const walk = (el, ins) => {
    Array.prototype.slice.call(el.children).forEach((c) => {
      const n = c.localName;
      if (n === 'r') {
        const props = runProps(c);
        const start = text().length;
        Array.prototype.slice.call(c.children).forEach((rc) => {
          const rn = rc.localName;
          if (rn === 't') raw.push(rc.textContent || '');
          else if (rn === 'tab') raw.push(' ');
          else if (rn === 'br') {
            if (attr(rc, 'type') === 'page') u.br = true;
            else raw.push(' ');
          } else if (rn === 'txbxContent') boxes.push(rc);
          else if (rn === 'drawing') object(rc, false);
          else if (rn === 'pict') object(rc, true);
          else if (rn === 'object') skipped('shape', 'фигура');
          else if (rn === 'oMath' || rn === 'oMathPara') skipped('math', 'формула', rc);
        });
        if (text().length > start) {
          if (props || ins) segs.push({ a: start, b: text().length, p: ins ? Object.assign({}, props || {}, { ins: true }) : props });
        }
      } else if (n === 'hyperlink' || n === 'smartTag') {
        walk(c, ins);
      } else if (n === 'ins' || n === 'moveTo') {
        /* Правка-вставка: текст на месте, но пометим его как вставленный. */
        walk(c, true);
      } else if (n === 'del' || n === 'moveFrom') {
        /* Правка-удаление: преобразователь этот текст выбрасывает —
           показываем его сами, зачёркнутым, на том же месте. */
        const t = deletedText(c);
        if (t) marks.push({ at: text().length, kind: 'del', text: t });
      } else if (n === 'txbxContent') {
        boxes.push(c);
      } else if (n === 'drawing') {
        object(c, false);
      } else if (n === 'pict') {
        object(c, true);
      } else if (n === 'oMath' || n === 'oMathPara') {
        skipped('math', 'формула', c);
      }
    });
  };
  walk(p, false);
  const cl = clean(text());
  u.text = cl.text;
  u.loose = loose(cl.text);
  u.segs = segs.map((s) => ({ a: cl.map[s.a], b: cl.map[s.b], p: s.p })).filter((s) => s.b > s.a);
  u.marks = marks.map((m) => ({ at: cl.map[m.at], kind: m.kind, text: m.text }));
  u.imgs = imgs;
  if (u.text) units.push(u);
  /* Отдельная строка с формулой или фигурой: текста нет, но сказать о ней
     надо — отдаём её как пометку. */
  else if (marks.length) { u.t = 'mark'; units.push(u); }
  else if (u.br) { u.t = 'br'; units.push(u); }
  /* Абзац без текста, но с картинкой: у него тоже бывает вид —
     например, картинку поставили по центру. */
  else if (imgs.length || p.getElementsByTagNameNS('*', 'drawing').length ||
           p.getElementsByTagNameNS('*', 'pict').length ||
           p.getElementsByTagNameNS('*', 'object').length) { u.t = 'img'; units.push(u); }
  boxes.forEach((b) => walkBlocks(b, units, ctx));
}

function walkBlocks(node, units, ctx) {
  Array.prototype.slice.call(node.children).forEach((c) => {
    const n = c.localName;
    if (n === 'p') paraUnit(c, units, ctx);
    else if (n === 'tbl') units.push({ t: 'tbl' });
    else if (n === 'sdt') { const sc = first(c, 'sdtContent'); if (sc) walkBlocks(sc, units, ctx); }
    else if (n === 'body' || n === 'sdtContent') walkBlocks(c, units, ctx);
  });
}

/* ============================================================
   Колонтитулы: шапка и подвал документа.
   В самом файле это отдельные части (header*.xml / footer*.xml), на них
   из главного текста ведут ссылки. В сплошной ленте их не видно —
   показываем отдельной строкой сверху и снизу. Номер страницы там не
   текст, а поле: на его месте ставим пометку.
   ============================================================ */
const RNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* Строки колонтитула: текст и поля (номер страницы, число страниц). */
function hfLines(doc) {
  const out = [];
  Array.prototype.slice.call(any(doc, 'p')).forEach((p) => {
    const segs = [];
    const push = (v) => {
      if (!v) return;
      const last = segs[segs.length - 1];
      if (last && !last.f) last.v += v;
      else segs.push({ v: v });
    };
    let open = 0;
    let done = 0;
    const walk = (el) => {
      Array.prototype.slice.call(el.children).forEach((c) => {
        const n = c.localName;
        if (n === 't') { if (!done) push(c.textContent || ''); }
        else if (n === 'tab') push(' ');
        else if (n === 'fldChar') {
          const k = attr(c, 'fldCharType');
          if (k === 'begin') open++;
          else if (k === 'end') { open--; if (open < 0) open = 0; done = 0; }
        } else if (n === 'instrText') {
          const v = String(c.textContent || '').toUpperCase();
          const f = /NUMPAGES/.test(v) ? 'pages' : (/PAGE/.test(v) ? 'page' : '');
          if (f) { segs.push({ f: f }); done = 1; }
        } else if (n === 'fldSimple') {
          const v = String(attr(c, 'instr') || '').toUpperCase();
          const f = /NUMPAGES/.test(v) ? 'pages' : (/PAGE/.test(v) ? 'page' : '');
          if (f) segs.push({ f: f });
        } else if (n !== 'pPr' && n !== 'rPr') walk(c);
      });
    };
    walk(p);
    if (segs.length) out.push(segs);
  });
  return out;
}

/* Готовая разметка колонтитула. Если там только поле без единого слова
   (пустой подвал с одним номером страницы) — показывать нечего. */
function hfHtml(lines) {
  if (!lines || !lines.some((s) => s.some((x) => !x.f && String(x.v || '').trim()))) return '';
  return lines.map((segs) => segs.map((s) => {
    if (s.f === 'page') return '<span class="doc-fld">номер страницы</span>';
    if (s.f === 'pages') return '<span class="doc-fld">всего страниц</span>';
    return esc(s.v);
  }).join('')).join('<br>');
}

async function relMap(zip) {
  const m = {};
  const f = zip.file('word/_rels/document.xml.rels');
  if (!f) return m;
  try {
    const dom = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
    Array.prototype.slice.call(any(dom, 'Relationship')).forEach((r) => {
      const id = r.getAttribute('Id') || '';
      const t = r.getAttribute('Target') || '';
      if (id && t) m[id] = t;
    });
  } catch (e) { /* нет связей — обойдёмся без них */ }
  return m;
}

async function hfPart(zip, rel, doc, kind) {
  let target = '';
  Array.prototype.slice.call(any(doc, kind + 'Reference')).some((r) => {
    const id = r.getAttributeNS(RNS, 'id') || r.getAttribute('r:id') || '';
    if (id && rel[id]) { target = rel[id]; return true; }
    return false;
  });
  const names = [];
  if (target) names.push('word/' + target.replace(/^\/?word\//, ''));
  const re = new RegExp('^word/' + kind + '\\d*\\.xml$');
  Object.keys(zip.files).sort().forEach((n) => { if (re.test(n) && names.indexOf(n) < 0) names.push(n); });
  for (let i = 0; i < names.length; i++) {
    const f = zip.file(names[i]);
    if (!f) continue;
    try {
      const dom = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
      if (!dom.getElementsByTagName('parsererror').length) return hfHtml(hfLines(dom));
    } catch (e) { /* часть не читается — пробуем следующую */ }
  }
  return '';
}

/* Абзацы документа по порядку: что за вид у каждого, что за текст и что
   из содержимого преобразователь не умеет показать. */
export async function docxLayoutPlan(bytes) {
  let zip = null;
  let doc = null;
  try {
    zip = await JSZip.loadAsync(bytes);
    const f = zip.file('word/document.xml') || zip.file('word/document2.xml');
    if (!f) return null;
    doc = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
  } catch (e) { return null; }
  if (!doc || doc.getElementsByTagName('parsererror').length) return null;
  const body = doc.getElementsByTagNameNS(WNS, 'body')[0];
  if (!body) return null;
  const units = [];
  const ctx = {};
  walkBlocks(body, units, ctx);
  let header = '';
  let footer = '';
  try {
    const rel = await relMap(zip);
    header = await hfPart(zip, rel, doc, 'header');
    footer = await hfPart(zip, rel, doc, 'footer');
  } catch (e) { header = ''; footer = ''; }
  /* Поля страницы: по ним видно, на каком расстоянии от края стоит шапка
     и где начинается сам текст — тот же отступ повторяем в упрощённом виде. */
  let margins = null;
  try {
    const pm = first(doc.getElementsByTagNameNS(WNS, 'sectPr')[0], 'pgMar');
    if (pm) {
      margins = {
        top: px(attr(pm, 'top')), header: px(attr(pm, 'header')),
        bottom: px(attr(pm, 'bottom')), footer: px(attr(pm, 'footer'))
      };
    }
  } catch (e) { margins = null; }
  if (!units.length && !ctx.math && !ctx.shape && !ctx.chart && !header && !footer) return null;
  return { units: units, dropped: ctx, header: header, footer: footer, margins: margins };
}

/* Есть ли в документе правки рецензента: вставки, удаления, перемещения.
   Нужно, чтобы переключатель «с правками / без правок» показывать только
   там, где правки действительно есть. */
export function docHasRevisions(layout) {
  const units = layout && layout.units;
  if (!units) return false;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (u.marks) { for (let j = 0; j < u.marks.length; j++) if (u.marks[j].kind === 'del') return true; }
    if (u.segs) { for (let j = 0; j < u.segs.length; j++) if (u.segs[j].p && u.segs[j].p.ins) return true; }
  }
  return false;
}

/* ============================================================
   2. Наложение на готовую разметку.
   ============================================================ */

const BLOCKS = 'p,h1,h2,h3,h4,h5,h6,table';

function blockStyle(u) {
  const st = [];
  const jc = { center: 'center', right: 'right', end: 'right', both: 'justify', justify: 'justify', left: 'left', start: 'left' }[u.jc];
  if (jc) st.push('text-align:' + jc);
  if (u.left) st.push('margin-left:' + u.left + 'px');
  if (u.first) st.push('text-indent:' + u.first + 'px');
  if (u.before) st.push('margin-top:' + u.before + 'px');
  if (u.after) st.push('margin-bottom:' + u.after + 'px');
  if (u.line && u.line > 0.85 && u.line < 4) st.push('line-height:' + u.line);
  return st.join(';');
}

function runStyle(p) {
  const st = [];
  if (p.color) st.push('color:#' + p.color);
  if (p.bg) st.push('background:#' + p.bg);
  if (p.pt) st.push('font-size:' + p.pt + 'pt');
  if (p.font) st.push("font-family:'" + p.font + "',ui-monospace,Menlo,Consolas,monospace");
  return st.join(';');
}

/* Картинка показывается тем размером, которым её поставили в документе
   (в ширину окна не раздувается — ограничение в оформлении). */
function sizeImg(el, ext) {
  if (!ext || !ext.w || !ext.h) return;
  if (ext.w < 16 || ext.w > 4000 || ext.h < 16 || ext.h > 4000) return;
  el.setAttribute('width', String(ext.w));
  el.setAttribute('height', String(ext.h));
  el.setAttribute('style', 'width:' + ext.w + 'px;height:auto;max-width:100%');
}

/* Текстовые узлы абзаца и их места в общей строке. */
function flatNodes(el) {
  const spans = [];
  const parts = [];
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let n = w.nextNode();
  let len = 0;
  while (n) {
    const v = n.nodeValue || '';
    spans.push({ node: n, start: len, end: len + v.length });
    parts.push(v);
    len += v.length;
    n = w.nextNode();
  }
  return { raw: parts.join(''), spans: spans };
}

function posOf(spans, idx) {
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (idx >= s.start && idx < s.end) return { node: s.node, off: idx - s.start };
  }
  const last = spans[spans.length - 1];
  if (!last) return null;
  if (idx <= spans[0].start) return { node: spans[0].node, off: 0 };
  if (idx >= last.end) return { node: last.node, off: (last.node.nodeValue || '').length };
  return null;
}

/* Оформление знаков накладываем справа налево, чтобы места, посчитанные
   заранее, оставались верными. */
function paintRuns(el, u) {
  const flat = flatNodes(el);
  if (!flat.spans.length) return;
  const cl = clean(flat.raw);
  if (cl.text !== u.text) return;
  u.segs.slice().sort((a, b) => b.a - a.a).forEach((s) => {
    const css = runStyle(s.p);
    if (!css && !s.p.ins) return;
    /* Места отрезков — в очищенном тексте; в узлах страницы — знаки
       исходной строки, поэтому переводим их обратно. */
    const a = cl.back[s.a];
    const b = cl.back[s.b];
    if (!(b > a)) return;
    const p1 = posOf(flat.spans, a);
    const p2 = posOf(flat.spans, b);
    if (!p1 || !p2) return;
    const r = document.createRange();
    try { r.setStart(p1.node, p1.off); r.setEnd(p2.node, p2.off); } catch (e) { return; }
    const wrap = document.createElement('span');
    /* Вставленная правка видна пометкой, а не только цветом. */
    if (s.p.ins) wrap.className = 'doc-ins';
    if (css) wrap.setAttribute('style', css);
    try {
      const frag = r.extractContents();
      wrap.appendChild(frag);
      r.insertNode(wrap);
    } catch (e) { /* частичное совпадение — пропускаем отрезок */ }
  });
}

/* Пометки о том, чего в упрощённом виде нет, ставим на то же место, где
   это было в документе. Узлы берём заново: наложение оформления выше их
   могло разделить. */
function paintMarks(el, u) {
  if (!u.marks || !u.marks.length) return;
  const flat = flatNodes(el);
  if (!flat.spans.length) return;
  const cl = clean(flat.raw);
  if (cl.text !== u.text) return;
  u.marks.slice().sort((a, b) => b.at - a.at).forEach((m) => {
    const pos = posOf(flat.spans, cl.back[m.at]);
    if (!pos) return;
    const chip = document.createElement('span');
    const del = m.kind === 'del';
    chip.className = del ? 'doc-del' : 'doc-mark';
    chip.textContent = m.text;
    /* Пометка перед вставкой не должна попадать внутрь её подсветки:
       ставим её рядом с вставленным отрезком, а не в самое его начало. */
    if (pos.off === 0) {
      const host = pos.node.parentNode;
      if (host && host.classList && host.classList.contains('doc-ins')) {
        let outer = host;
        while (outer.parentNode && outer.parentNode.classList && outer.parentNode.classList.contains('doc-ins')) outer = outer.parentNode;
        const before = document.createRange();
        try { before.setStartBefore(outer); before.collapse(true); before.insertNode(chip); return; } catch (e) { /* ниже поставим как обычно */ }
      }
    }
    const r = document.createRange();
    try { r.setStart(pos.node, pos.off); r.setEnd(pos.node, pos.off); } catch (e) { return; }
    try { r.insertNode(chip); } catch (e) { /* место занято — пропускаем */ }
  });
}

/* Разрыв страницы в сплошной ленте не виден — отмечаем его тонкой линией.
   Надпись рисуем оформлением, а не текстом: в самом документе её нет,
   она не должна попадать в копируемый текст. */
function pageBreak(el) {
  const box = document.createElement('div');
  box.className = 'doc-pgbr';
  box.appendChild(document.createElement('i'));
  if (el.parentNode) el.parentNode.insertBefore(box, el);
}

export function applyLayout(root, layout) {
  const units = layout && layout.units;
  if (!root || !units || !units.length) return;
  const blocks = Array.prototype.slice.call(root.querySelectorAll(BLOCKS))
    .filter((el) => el.tagName === 'TABLE' || !el.closest('table'))
    .filter((el) => !(el.parentElement && el.parentElement.closest('p,h1,h2,h3,h4,h5,h6')));
  let xi = 0;
  let brk = false;
  let pend = [];
  /* Разрыв страницы и пометки о том, что целиком не показывается, стоят в
     документе между абзацами: запоминаем их и выводим перед ближайшим
     абзацем, который нашли в разметке. */
  const show = (el) => {
    if (brk) { pageBreak(el); brk = false; }
    if (!pend.length) return;
    const box = document.createElement('div');
    box.className = 'doc-bits';
    pend.forEach((m) => {
      const chip = document.createElement('span');
      chip.className = m.kind === 'del' ? 'doc-del' : 'doc-mark';
      chip.textContent = m.text;
      box.appendChild(chip);
    });
    if (el.parentNode) el.parentNode.insertBefore(box, el);
    pend = [];
  };
  blocks.forEach((el) => {
    const tbl = el.tagName === 'TABLE';
    const picBlock = !tbl && !loose(el.textContent || '') && !!el.querySelector('img');
    while (xi < units.length) {
      const u0 = units[xi];
      if (u0.t === 'mark' || (!u0.text && (u0.t === 'br' || u0.br))) {
        if (u0.br) brk = true;
        if (u0.marks) u0.marks.forEach((m) => pend.push(m));
        xi++;
        continue;
      }
      /* Рамка с текстом без картинки: сам текст на месте отдельным абзацем. */
      if (u0.t === 'img' && !picBlock && !(u0.imgs && u0.imgs.length)) { xi++; continue; }
      break;
    }
    let hit = null;
    const stop = Math.min(units.length, xi + 8);
    for (let k = xi; k < stop; k++) {
      const u = units[k];
      if (u.t === 'tbl') { if (tbl) { hit = k; break; } continue; }
      if (u.t === 'img') { if (picBlock) { hit = k; break; } continue; }
      if (!u.text) { if (u.br) brk = true; continue; }
      if (tbl || picBlock) continue;
      const lt = loose(el.textContent || '');
      if (lt && (lt.indexOf(u.loose) === 0 || u.loose.indexOf(lt) === 0)) { hit = k; break; }
    }
    if (hit === null) return;
    const u = units[hit];
    xi = hit + 1;
    show(el);
    if (u.br) pageBreak(el);
    if (tbl) return;
    const st = blockStyle(u);
    if (st) el.setAttribute('style', (el.getAttribute('style') ? el.getAttribute('style') + ';' : '') + st);
    if (u.imgs && u.imgs.length) {
      const els = Array.prototype.slice.call(el.querySelectorAll('img'));
      /* Размеры берём, только если картинок ровно столько же, сколько
         описано в файле: иначе лучше натуральный размер, чем чужой. */
      if (els.length === u.imgs.length) els.forEach((im, k) => sizeImg(im, u.imgs[k]));
    }
    if (u.segs && u.segs.length) paintRuns(el, u);
    if (u.marks && u.marks.length) paintMarks(el, u);
  });
}

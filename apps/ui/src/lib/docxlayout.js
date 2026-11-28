/* ============================================================
   Оформление абзацев и знаков прямо из файла Word.

   Упрощённый преобразователь отдаёт смысловую разметку (заголовки, списки,
   жирный и курсив), но всё, что касается вида, теряет. Поэтому читаем из
   самого файла выравнивание, отступы и интервалы абзацев, цвет, размер и
   шрифт текста, разрывы страниц и размеры картинок — и накладываем это на
   готовую разметку: идём по абзацам документа и по абзацам разметки
   параллельно, сверяя тексты.

   Работает на главном потоке: нужны распаковка архива и разбор XML
   (в фоновом потоке нет разбора XML, только сам преобразователь).
   ============================================================ */
import JSZip from 'jszip';

const WNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

/* Твипы Word (1/1440 дюйма) → пиксели на экране. */
function px(tw) {
  const n = Number(tw);
  return n > 0 ? Math.round(n * 96 / 1440) : 0;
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
   (код, таблицы значений). Остальные оставляем нашим. */
const MONO = /mono|consol|courier|menlo|lucida console|cascadia/i;

/* ============================================================
   1. Разбор абзацев: вид, отступы, интервалы и отрезки текста.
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
  return { text: out.slice(0, end), map: map };
}

/* Тот же текст, но без знаков препинания — по нему сверяем абзацы,
   когда разметка добавила своё (например, пометку сноски). */
export function loose(s) {
  const t = String(s == null ? '' : s).toLowerCase();
  try { return t.replace(/[^\p{L}\p{N}]+/gu, ''); }
  catch (e) { return t.replace(/[^a-zа-яё0-9]+/gi, ''); }
}

export { clean };

function paraUnit(p, units) {
  const pr = Array.prototype.slice.call(p.children).find((x) => x.localName === 'pPr');
  const u = { t: 'p', text: '', loose: '', jc: '', left: 0, first: 0, before: 0, after: 0, line: 0, br: false, segs: [] };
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
  const boxes = [];
  const text = () => raw.join('');
  const walk = (el) => {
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
        });
        if (text().length > start && props) segs.push({ a: start, b: text().length, p: props });
      } else if (n === 'hyperlink' || n === 'smartTag' || n === 'ins') {
        walk(c);
      } else if (n === 'txbxContent') {
        boxes.push(c);
      }
    });
  };
  walk(p);
  const cl = clean(text());
  u.text = cl.text;
  u.loose = loose(cl.text);
  u.segs = segs.map((s) => ({ a: cl.map[s.a], b: cl.map[s.b], p: s.p })).filter((s) => s.b > s.a);
  if (u.text) units.push(u);
  else if (u.br) { u.t = 'br'; units.push(u); }
  /* Абзац без текста, но с картинкой: у него тоже бывает вид —
     например, картинку поставили по центру. */
  else if (p.getElementsByTagNameNS('*', 'drawing').length ||
           p.getElementsByTagNameNS('*', 'pict').length ||
           p.getElementsByTagNameNS('*', 'object').length) { u.t = 'img'; units.push(u); }
  boxes.forEach((b) => walkBlocks(b, units));
}

function walkBlocks(node, units) {
  Array.prototype.slice.call(node.children).forEach((c) => {
    const n = c.localName;
    if (n === 'p') paraUnit(c, units);
    else if (n === 'tbl') units.push({ t: 'tbl' });
    else if (n === 'sdt') { const sc = first(c, 'sdtContent'); if (sc) walkBlocks(sc, units); }
    else if (n === 'body' || n === 'sdtContent') walkBlocks(c, units);
  });
}

/* Абзацы документа по порядку: что за вид у каждого и что за текст. */
export async function docxLayoutPlan(bytes) {
  let doc = null;
  try {
    const zip = await JSZip.loadAsync(bytes);
    const f = zip.file('word/document.xml') || zip.file('word/document2.xml');
    if (!f) return null;
    doc = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
  } catch (e) { return null; }
  if (!doc || doc.getElementsByTagName('parsererror').length) return null;
  const body = doc.getElementsByTagNameNS(WNS, 'body')[0];
  if (!body) return null;
  const units = [];
  walkBlocks(body, units);
  return units.length ? { units: units } : null;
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
    if (!css) return;
    const a = cl.map[s.a];
    const b = cl.map[s.b];
    if (!(b > a)) return;
    const p1 = posOf(flat.spans, a);
    const p2 = posOf(flat.spans, b);
    if (!p1 || !p2) return;
    const r = document.createRange();
    try { r.setStart(p1.node, p1.off); r.setEnd(p2.node, p2.off); } catch (e) { return; }
    const wrap = document.createElement('span');
    wrap.setAttribute('style', css);
    try {
      const frag = r.extractContents();
      wrap.appendChild(frag);
      r.insertNode(wrap);
    } catch (e) { /* частичное совпадение — пропускаем отрезок */ }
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
  blocks.forEach((el) => {
    const tbl = el.tagName === 'TABLE';
    const pic = !tbl && !loose(el.textContent || '') && !!el.querySelector('img');
    let hit = null;
    const stop = Math.min(units.length, xi + 8);
    for (let k = xi; k < stop; k++) {
      const u = units[k];
      if (u.t === 'tbl') { if (tbl) { hit = k; break; } continue; }
      if (u.t === 'img') { if (pic) { hit = k; break; } continue; }
      if (!u.text) { if (u.br) brk = true; continue; }
      if (tbl || pic) continue;
      const lt = loose(el.textContent || '');
      if (lt && (lt.indexOf(u.loose) === 0 || u.loose.indexOf(lt) === 0)) { hit = k; break; }
    }
    if (brk && !tbl) { pageBreak(el); brk = false; }
    if (hit === null) return;
    const u = units[hit];
    xi = hit + 1;
    if (u.br) pageBreak(el);
    if (tbl) return;
    const st = blockStyle(u);
    if (st) el.setAttribute('style', (el.getAttribute('style') ? el.getAttribute('style') + ';' : '') + st);
    if (u.segs && u.segs.length) paintRuns(el, u);
  });
}

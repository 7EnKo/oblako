/* ============================================================
   Показ документов прямо в окне: разметка текста, подсветка кода,
   страницы и файлы Word. Всё разбирается здесь же — файл берётся
   у службы как есть, разметка собирается на месте.
   ============================================================ */

import { marked } from 'marked';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/github-dark.css';
import JSZip from 'jszip';
import { applyLayout } from './docxlayout.js';

/* Очень большой текст не подсвечиваем: разбор занял бы больше времени,
   чем человек потратит на чтение. */
const HL_MAX = 400000;

const MD_EXT = ['md', 'markdown', 'mdown', 'mkd', 'mdx'];
const HTML_EXT = ['html', 'htm', 'xhtml'];
const DOC_EXT = ['docx'];
const CODE_EXT = ['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'cs', 'php', 'swift', 'scala', 'sh', 'bash', 'zsh', 'ps1',
  'bat', 'cmd', 'sql', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'css', 'scss',
  'less', 'sass', 'xml', 'svg', 'svelte', 'vue', 'pl', 'lua', 'r', 'dart', 'ex', 'exs', 'erl', 'hs',
  'clj', 'groovy', 'gradle', 'dockerfile', 'makefile', 'mk', 'cmake', 'tex', 'proto', 'graphql', 'gql',
  'patch', 'diff'];

/* Что за имя у вложения: расширение берём из самого конца имени. */
export function extOfName(name) {
  const m = /\.([A-Za-z0-9]{1,8})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

/* Как показывать этот файл: разметка, страница, документ Word, код или
   просто текст. */
export function docKind(name) {
  const e = extOfName(name);
  if (MD_EXT.indexOf(e) >= 0) return 'md';
  if (DOC_EXT.indexOf(e) >= 0) return 'docx';
  /* Всё остальное показываем обычным текстом: своя разметка и подсветка
     смотрятся неровно, поэтому включены только для разметки и Word. */
  return 'text';
}

/* Язык для подсветки: имя из файла переводим на тот, что понимает разбор. */
const LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', py: 'python', rb: 'ruby', go: 'go', rs: 'rust',
  java: 'java', kt: 'kotlin', kts: 'kotlin', cs: 'csharp', php: 'php', swift: 'swift',
  sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', bat: 'dos', cmd: 'dos',
  json: 'json', jsonl: 'json', yml: 'yaml', yaml: 'yaml', ini: 'ini', cfg: 'ini', conf: 'ini',
  toml: 'ini', css: 'css', scss: 'scss', less: 'less', sass: 'scss',
  html: 'xml', htm: 'xml', xml: 'xml', svg: 'xml', vue: 'xml', svelte: 'xml',
  md: 'markdown', markdown: 'markdown', sql: 'sql', lua: 'lua', r: 'r', dart: 'dart',
  pl: 'perl', perl: 'perl', diff: 'diff', patch: 'diff', dockerfile: 'dockerfile',
  makefile: 'makefile', mk: 'makefile', cmake: 'cmake', graphql: 'graphql', gql: 'graphql',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', scala: 'scala',
  ex: 'elixir', exs: 'elixir', erl: 'erlang', hs: 'haskell', clj: 'clojure',
  groovy: 'groovy', gradle: 'groovy', tex: 'latex', proto: 'protobuf'
};

function langOf(name) {
  const e = extOfName(name);
  const l = LANG[e] || e;
  return hljs.getLanguage(l) ? l : '';
}

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(s) {
  return String(s === undefined || s === null ? '' : s).replace(/[&<>"']/g, (c) => ESC[c]);
}

/* ---------- уборка разметки ----------
   Документ приходит снаружи, поэтому в окно его пускаем только после уборки:
   убираем всё, что может что-то запустить, и оставляем обычное чтение. */
const OK_TAGS = new Set(['A', 'B', 'I', 'U', 'S', 'EM', 'STRONG', 'CODE', 'PRE', 'SPAN', 'DIV', 'P', 'BR',
  'HR', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'THEAD', 'TBODY',
  'TFOOT', 'TR', 'TD', 'TH', 'IMG', 'DEL', 'INS', 'SUP', 'SUB', 'MARK', 'DL', 'DT', 'DD', 'FIGURE',
  'FIGCAPTION', 'KBD', 'SAMP', 'VAR', 'ABBR', 'SECTION', 'ARTICLE', 'DETAILS', 'SUMMARY', 'CAPTION',
  'SMALL', 'TT', 'BODY']);
const OK_ATTR = new Set(['href', 'title', 'src', 'alt', 'colspan', 'rowspan', 'align', 'class', 'start',
  'id', 'lang', 'width', 'height', 'datetime', 'cite', 'type', 'data-di']);
const NO_TAGS = ['script', 'style', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'input',
  'button', 'textarea', 'select', 'option', 'svg', 'math', 'frame', 'frameset', 'applet', 'audio',
  'video', 'source', 'track', 'template', 'portal'];

function safeUrl(v) {
  const s = String(v || '').replace(/[\u0000-\u0020]/g, '').toLowerCase();
  if (!s) return false;
  if (s[0] === '#') return true;
  if (s.indexOf('http://') === 0 || s.indexOf('https://') === 0 || s.indexOf('mailto:') === 0) return true;
  /* Картинку из самого документа (её подставляют прямо в текст) пускаем —
     но только снимок, ничего исполняемого. */
  if (/^data:image\/(png|jpe?g|gif|webp|bmp);base64,/.test(s)) return true;
  return s.indexOf(':') < 0;
}

function tidy(html) {
  let doc;
  try { doc = new DOMParser().parseFromString('<body>' + String(html || '') + '</body>', 'text/html'); }
  catch (e) { return ''; }
  const root = doc.body;
  NO_TAGS.forEach((t) => {
    Array.prototype.slice.call(root.getElementsByTagName(t)).forEach((n) => {
      if (n.parentNode) n.parentNode.removeChild(n);
    });
  });
  const walk = (el) => {
    Array.prototype.slice.call(el.children).forEach((c) => {
      if (!OK_TAGS.has(c.tagName)) {
        const text = doc.createTextNode(c.textContent || '');
        if (c.parentNode) c.parentNode.replaceChild(text, c);
        return;
      }
      Array.prototype.slice.call(c.attributes).forEach((a) => {
        const name = a.name.toLowerCase();
        if (!OK_ATTR.has(name) || name.indexOf('on') === 0) { c.removeAttribute(a.name); return; }
        if ((name === 'href' || name === 'src') && !safeUrl(a.value)) { c.removeAttribute(a.name); return; }
        if (name === 'class') c.setAttribute('class', String(a.value).replace(/[^A-Za-z0-9_-]+/g, ' ').trim());
      });
      walk(c);
    });
  };
  walk(root);
  return root.innerHTML;
}

export { tidy };

/* ---------- разметка (md) ---------- */
function highlightInto(doc) {
  Array.prototype.slice.call(doc.querySelectorAll('pre code')).forEach((el) => {
    const text = el.textContent || '';
    if (text.length > HL_MAX) return;
    const m = /language-([A-Za-z0-9_+-]+)/.exec(el.className || '');
    let val = '';
    try {
      if (m && hljs.getLanguage(m[1])) val = hljs.highlight(text, { language: m[1], ignoreIllegals: true }).value;
      else if (/^\s*[[{]/.test(text)) val = hljs.highlight(text, { language: 'json', ignoreIllegals: true }).value;
      else val = hljs.highlightAuto(text).value;
    } catch (e) { val = esc(text); }
    el.innerHTML = val;
    el.className = 'hljs';
  });
}

export function renderMarkdown(text) {
  let html = '';
  try {
    marked.setOptions({ gfm: true, breaks: false, mangle: false, headerIds: false, silent: true });
    html = marked.parse(String(text || ''));
  } catch (e) { return ''; }
  html = tidy(html);
  let doc;
  try { doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html'); } catch (e) { return html; }
  highlightInto(doc);
  return tidy(doc.body.innerHTML);
}

/* ---------- код ---------- */
/* Понятно ли по имени файла, что это текст программы. */
export function isCodeName(name) {
  return CODE_EXT.indexOf(extOfName(name)) >= 0;
}

/* Язык файла — тот, что понимает подсветка (пусто, если язык незнаком). */
export function codeLang(name) {
  return langOf(name);
}

/* Показ кода с подсветкой, как в среде разработки. Код заворачиваем в блок
   разметки (точно такой же, как делают внутри файлов .md) и разбираем тем же
   способом, что и разметку, — подсветка и оформление получаются привычными.
   Забор вокруг кода берём длиннее самых длинных обратных кавычек внутри:
   иначе свой забор в коде разорвал бы блок. */
export function renderCodeFile(text, name) {
  const body = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  if (!body.trim()) return '';
  const lang = langOf(name);
  const run = (body.match(/`+/g) || []).reduce((m, x) => Math.max(m, x.length), 0);
  const fence = '`'.repeat(Math.max(3, run + 1));
  return renderMarkdown(fence + lang + '\n' + body + '\n' + fence);
}

/* ---------- документ Word ----------
   Файл Word — это набор файлов внутри одного. Читаем главный из них и
   собираем разметку: заголовки, выделения, списки, таблицы. */
const WNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

function wRuns(el) {
  const out = [];
  Array.prototype.slice.call(el.getElementsByTagNameNS(WNS, 'r')).forEach((r) => {
    const props = r.getElementsByTagNameNS(WNS, 'rPr')[0];
    const bold = !!props && props.getElementsByTagNameNS(WNS, 'b').length > 0;
    const ital = !!props && props.getElementsByTagNameNS(WNS, 'i').length > 0;
    const strike = !!props && props.getElementsByTagNameNS(WNS, 'strike').length > 0;
    let s = '';
    Array.prototype.slice.call(r.children).forEach((c) => {
      const n = c.localName;
      if (n === 't') s += c.textContent || '';
      else if (n === 'tab') s += '\t';
      else if (n === 'br') s += '\n';
    });
    if (!s) return;
    let h = esc(s);
    if (bold) h = '<strong>' + h + '</strong>';
    if (ital) h = '<em>' + h + '</em>';
    if (strike) h = '<s>' + h + '</s>';
    out.push(h);
  });
  return out.join('').replace(/\n{3,}/g, '\n\n');
}

function wPara(el) {
  const st = el.getElementsByTagNameNS(WNS, 'pStyle')[0];
  const style = st ? (st.getAttributeNS(WNS, 'val') || '') : '';
  const list = el.getElementsByTagNameNS(WNS, 'numPr').length > 0;
  const txt = wRuns(el);
  if (!txt.replace(/\s|&nbsp;/g, '')) return '';
  const m = /^heading\s*(\d)/i.exec(style) || /^заголовок\s*(\d)/i.exec(style);
  if (m) {
    const lv = Math.min(6, Math.max(1, Number(m[1]) || 1));
    return '<h' + lv + '>' + txt + '</h' + lv + '>';
  }
  if (/^(title|заголовок|subtitle)/i.test(style)) return '<h1>' + txt + '</h1>';
  if (list) return '<li>' + txt + '</li>';
  return '<p>' + txt.replace(/\n/g, '<br>') + '</p>';
}

function wTable(el) {
  const rows = Array.prototype.slice.call(el.getElementsByTagNameNS(WNS, 'tr'));
  if (!rows.length) return '';
  let html = '<table>';
  rows.forEach((r) => {
    html += '<tr>';
    Array.prototype.slice.call(r.getElementsByTagNameNS(WNS, 'tc')).forEach((c) => {
      const ps = Array.prototype.slice.call(c.getElementsByTagNameNS(WNS, 'p'));
      const inner = ps.map((p) => wRuns(p)).filter((x) => x.replace(/\s|&nbsp;/g, '')).join('<br>');
      html += '<td>' + inner + '</td>';
    });
    html += '</tr>';
  });
  return html + '</table>';
}

/* Собираем документ Word: на входе — сами байты файла. */
export async function renderDocx(bytes) {
  let xml = '';
  try {
    const zip = await JSZip.loadAsync(bytes);
    const f = zip.file('word/document.xml') || zip.file('word/document2.xml');
    if (!f) return '';
    xml = await f.async('string');
  } catch (e) { return ''; }
  let doc;
  try { doc = new DOMParser().parseFromString(xml, 'application/xml'); }
  catch (e) { return ''; }
  if (doc.getElementsByTagName('parsererror').length) return '';
  const body = doc.getElementsByTagNameNS(WNS, 'body')[0];
  if (!body) return '';
  const out = [];
  let inList = false;
  Array.prototype.slice.call(body.children).forEach((el) => {
    const n = el.localName;
    if (n === 'p') {
      const h = wPara(el);
      if (!h) return;
      const isLi = h.indexOf('<li>') === 0;
      if (isLi && !inList) { out.push('<ul>'); inList = true; }
      if (!isLi && inList) { out.push('</ul>'); inList = false; }
      out.push(h);
    } else if (n === 'tbl') {
      if (inList) { out.push('</ul>'); inList = false; }
      out.push(wTable(el));
    }
  });
  if (inList) out.push('</ul>');
  return tidy(out.join('\n'));
}

/* ---------- оформление таблиц в упрощённом виде ----------
   Готовый преобразователь отдаёт таблицы «голыми»: ни границ, ни шапки, ни
   ширин столбцов. Поэтому смотрим сам файл: есть ли у таблицы границы,
   помечена ли первая строка шапкой, какие ширины у столбцов. Своё оформление
   добавляем пометками (классами): готовые стили файла до окна не доходят —
   их снимает уборка разметки, а классы она пропускает. */

function wAttr(el, name) {
  if (!el) return '';
  return el.getAttributeNS(WNS, name) || el.getAttribute('w:' + name) || '';
}

/* Видна ли хоть одна граница в наборе границ Word. */
function borderVisible(el) {
  if (!el) return false;
  return Array.prototype.slice.call(el.children || []).some((k) => {
    const v = String(wAttr(k, 'val') || '').toLowerCase();
    return !!v && v !== 'none' && v !== 'nil';
  });
}

/* Ширина столбцов в процентах от ширины листа. */
function colsOf(tbl) {
  const grid = tbl.getElementsByTagNameNS(WNS, 'tblGrid')[0];
  if (!grid) return null;
  const ws = Array.prototype.slice.call(grid.getElementsByTagNameNS(WNS, 'gridCol'))
    .map((g) => Number(wAttr(g, 'w')) || 0);
  const total = ws.reduce((a, b) => a + b, 0);
  if (!ws.length || total <= 0) return null;
  return ws.map((w) => Math.round((w / total) * 1000) / 10);
}

/* Стили таблиц из styles.xml: имя стиля → есть ли границы и шапка. */
function tableStyles(xml) {
  const map = new Map();
  if (!xml) return map;
  let doc = null;
  try { doc = new DOMParser().parseFromString(xml, 'application/xml'); } catch (e) { return map; }
  Array.prototype.slice.call(doc.getElementsByTagNameNS(WNS, 'style')).forEach((st) => {
    if (wAttr(st, 'type') !== 'table') return;
    const id = wAttr(st, 'styleId');
    if (!id) return;
    const based = st.getElementsByTagNameNS(WNS, 'basedOn')[0];
    const rec = { based: wAttr(based, 'val'), borders: borderVisible(st.getElementsByTagNameNS(WNS, 'tblBorders')[0]), head: false };
    Array.prototype.slice.call(st.getElementsByTagNameNS(WNS, 'tblStylePr')).forEach((sp) => {
      if (wAttr(sp, 'type') !== 'firstRow') return;
      const fill = String(wAttr(sp.getElementsByTagNameNS(WNS, 'shd')[0], 'fill') || '').toLowerCase();
      if (fill && fill !== 'auto' && fill !== 'ffffff') rec.head = true;
      if (borderVisible(sp.getElementsByTagNameNS(WNS, 'tcBorders')[0])) rec.borders = true;
    });
    map.set(id, rec);
  });
  return map;
}

/* Стиль таблицы вместе с тем, от чего он унаследован. */
function styleOf(map, id) {
  let out = null;
  let cur = id;
  for (let n = 0; cur && n < 6; n++) {
    const r = map.get(cur);
    if (!r) break;
    out = { borders: !!(out && out.borders) || r.borders, head: !!(out && out.head) || r.head };
    cur = r.based;
  }
  return out;
}

/* Что за оформление у таблиц файла — по порядку следования в документе. */
export async function docxTablePlan(bytes) {
  let doc = null;
  let styles = new Map();
  try {
    const zip = await JSZip.loadAsync(bytes);
    const f = zip.file('word/document.xml') || zip.file('word/document2.xml');
    if (!f) return null;
    const xml = await f.async('string');
    const sf = zip.file('word/styles.xml');
    styles = tableStyles(sf ? await sf.async('string') : '');
    doc = new DOMParser().parseFromString(xml, 'application/xml');
  } catch (e) { return null; }
  if (!doc || doc.getElementsByTagName('parsererror').length) return null;
  const body = doc.getElementsByTagNameNS(WNS, 'body')[0];
  if (!body) return null;
  return Array.prototype.slice.call(body.getElementsByTagNameNS(WNS, 'tbl')).map((tbl) => {
    const pr = tbl.getElementsByTagNameNS(WNS, 'tblPr')[0];
    const st = styleOf(styles, wAttr(pr && pr.getElementsByTagNameNS(WNS, 'tblStyle')[0], 'val'));
    let borders = !!(st && st.borders) || borderVisible(pr && pr.getElementsByTagNameNS(WNS, 'tblBorders')[0]);
    let head = !!(st && st.head);
    const first = Array.prototype.slice.call(tbl.children).filter((x) => x.localName === 'tr')[0];
    if (first) {
      const trPr = first.getElementsByTagNameNS(WNS, 'trPr')[0];
      if (trPr && trPr.getElementsByTagNameNS(WNS, 'tblHeader').length) head = true;
      if (!head) {
        head = Array.prototype.slice.call(first.getElementsByTagNameNS(WNS, 'shd')).some((sh) => {
          const v = String(wAttr(sh, 'fill') || '').toLowerCase();
          return !!v && v !== 'auto' && v !== 'ffffff';
        });
      }
    }
    return { b: borders, h: head, cols: colsOf(tbl) };
  });
}

/* Кладём на разметку документа наши пометки: таблицам — границы, шапку и
   ширины столбцов, подписям и цитатам — свой вид. */
/* Пометки в разметке: ширины и шапки таблиц, выравнивание, отступы, цвет и
   размер текста, разрывы страниц. Сведения о файле приходят либо списком
   таблиц (старый вызов), либо одним сводом. */
export function decorateDocx(html, plan) {
  const src = String(html || '');
  if (!src) return src;
  const tables = Array.isArray(plan) ? plan : ((plan && plan.tables) || null);
  const layout = (!Array.isArray(plan) && plan && plan.layout) || null;
  let doc = null;
  try { doc = new DOMParser().parseFromString('<div>' + src + '</div>', 'text/html'); } catch (e) { return src; }
  const root = doc.body.firstChild;
  if (!root) return src;
  /* Ссылка на сноску выходит двойным верхним индексом — внешний слой лишний.
     Разворачиваем вложенные «индекс в индексе» снаружи внутрь. */
  Array.prototype.slice.call(root.querySelectorAll('sup')).reverse().forEach((s) => {
    const only = s.children.length === 1 ? s.children[0] : null;
    if (only && only.tagName === 'SUP' && s.firstChild === only && s.lastChild === only) {
      s.parentNode.replaceChild(only, s);
    }
  });
  /* Сноски и концевые примечания в конце документа: у них свой вид —
     отделённый от текста список. */
  Array.prototype.slice.call(root.querySelectorAll('li[id^="footnote"], li[id^="endnote"]')).forEach((li) => {
    li.classList.add('doc-note');
    const list = li.parentElement;
    if (list && list.tagName === 'OL') list.classList.add('doc-notes');
  });
  Array.prototype.slice.call(root.querySelectorAll('table')).forEach((t, i) => {
    const p = (tables && tables[i]) || null;
    t.classList.add('doc-tbl');
    /* В упрощённом виде таблицу нужно видеть даже тогда, когда в самом файле
       линий нет: иначе столбцы сливаются в сплошной текст. Поэтому светлые
       разделители ставим всегда, а настоящие границы из файла — темнее. */
    t.classList.add('doc-tbl-b');
    if (p && p.b) t.classList.add('doc-tbl-strong');
    if (p && p.h) t.classList.add('doc-tbl-head');
    else if (!p) {
      const fr = Array.prototype.slice.call(t.querySelectorAll('tr'))[0];
      const cells = fr ? Array.prototype.slice.call(fr.children) : [];
      if (cells.length && cells.every((c) => c.querySelector('strong, b'))) {
        t.classList.add('doc-tbl-head');
      }
    }
    if (p && p.cols && p.cols.length && !t.querySelector('colgroup')) {
      const cg = doc.createElement('colgroup');
      p.cols.forEach((w) => {
        const c = doc.createElement('col');
        c.setAttribute('width', String(w) + '%');
        cg.appendChild(c);
      });
      t.insertBefore(cg, t.firstChild);
    }
  });
  /* Вид абзацев и знаков накладываем после таблиц: внутри таблиц абзацев не
     размечаем, у них своя раскладка по столбцам. */
  if (layout) { try { applyLayout(root, layout); } catch (e) {} }
  /* Шапка и подвал документа отдельными строками сверху и снизу: в сплошной
     ленте текста их не видно, а знать о них надо. Отступ до текста берём из
     полей страницы самого файла — так же, как это сделал бы Word. */
  const margins = (layout && layout.margins) || null;
  if (layout && layout.header) {
    const h = doc.createElement('div');
    h.className = 'doc-head';
    h.innerHTML = layout.header;
    const gap = Math.max(12, ((margins && margins.top) || 96) - ((margins && margins.header) || 48));
    h.setAttribute('style', 'min-height:' + gap + 'px');
    root.insertBefore(h, root.firstChild);
  }
  if (layout && layout.footer) {
    const f = doc.createElement('div');
    f.className = 'doc-foot';
    f.innerHTML = layout.footer;
    const gap = Math.max(12, ((margins && margins.bottom) || 96) - ((margins && margins.footer) || 48));
    f.setAttribute('style', 'margin-top:' + gap + 'px');
    root.appendChild(f);
  }
  return root.innerHTML;
}

/* О том, что преобразователь не разобрал, честнее сказать прямо: формулы и
   фигуры иначе пропадают молча. Если мы сами посчитали, чего не хватает,
   называем и число. */
export function docxWarn(messages, layout) {
  const d = (layout && layout.dropped) || null;
  const parts = [];
  if (d) {
    if (d.math) parts.push('формулы: ' + d.math);
    if (d.chart) parts.push('диаграммы: ' + d.chart);
    if (d.shape) parts.push('фигуры: ' + d.shape);
  }
  if (parts.length) {
    return 'Часть содержимого в упрощённом виде не показывается (' + parts.join(', ') + ') — откройте вид «как в Word».';
  }
  const list = (messages || []).map((m) => String((m && m.message) || ''));
  const bad = list.some((m) => /unrecognised element|unsupported|not supported/i.test(m));
  return bad ? 'Часть оформления в упрощённом виде не показывается (формулы, фигуры, диаграммы) — откройте вид «как в Word».' : '';
}

/* Как читать стили документа Word — в отдельном файле: он же нужен
   фоновому разбору, которому вся библиотека показа ни к чему. */
export { DOCX_STYLE_MAP } from './docxmap.js';

/* Вид абзацев и знаков из самого файла — в своём файле: он крупный и
   самостоятельный, а таблицы и разметка остаются здесь. */
export { docxLayoutPlan, docHasRevisions } from './docxlayout.js';

export function renderPlain(text) {
  return '<pre class="hljs-block plain"><code>' + esc(text) + '</code></pre>';
}

/* ============================================================
   Быстрый показ файла Word.
   1) «Мгновенный» текстовый предпросмотр: из книги сразу вынимаем
      word/document.xml и отдаём текст — это десятки миллисекунд даже на
      многомегабайтном файле, поэтому окно не ждёт полного разбора.
   2) Полный разбор — в отдельном потоке: пока он идёт, страница живая.
   3) Картинки подставляем по мере прокрутки, а не все сразу.
   ============================================================ */

function wDecode(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (m, d) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, '&');
}

/* Текст документа без разметки: годен для мгновенного показа. */
export async function quickDocText(bytes) {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const f = zip.file('word/document.xml') || zip.file('word/document2.xml');
    if (!f) return null;
    const xml = await f.async('string');
    const text = wDecode(xml
      .replace(/<w:instrText[^>]*>[\s\S]*?<\/w:instrText>/g, '')
      .replace(/<w:tab\b[^>]*\/?>/g, '\t')
      .replace(/<w:br\b[^>]*\/?>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tr>/g, '\n')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<[^>]+>/g, ''))
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/\n\t+/g, '\n')
      .trim();
    return text ? { text, chars: text.length, bytes: xml.length } : null;
  } catch (e) { return null; }
}

/* Полный разбор в отдельном потоке. Если он недоступен или сорвался —
   возвращаем пусто, и документ соберёт обычный путь в самом окне. */
export function parseDocxOffThread(buf) {
  return new Promise((resolve) => {
    let w = null;
    try { w = new Worker(new URL('./docx.worker.js', import.meta.url), { type: 'module' }); }
    catch (e) { resolve(null); return; }
    if (!w) { resolve(null); return; }
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { w.terminate(); } catch (e) {}
      resolve(v);
    };
    w.onmessage = (ev) => {
      const d = ev.data || {};
      finish(d.ok ? { html: d.html || '', images: d.images || [] } : null);
    };
    w.onerror = () => finish(null);
    try { w.postMessage({ buf }, [buf]); } catch (e) { finish(null); }
  });
}

/* Картинки из документа показываем тогда, когда до них дошла прокрутка:
   держать в тексте сразу все тяжело и долго (снимки кодируются целиком). */
export function mountDocImages(root, images, keep) {
  if (!root || !images || !images.length) return;
  const list = Array.prototype.slice.call(root.querySelectorAll('img[data-di]'));
  if (!list.length) return;
  const show = (img) => {
    const at = Number(img.getAttribute('data-di'));
    const rec = images[at];
    if (!rec || !rec.buf) { img.removeAttribute('data-di'); return; }
    let url = '';
    try { url = URL.createObjectURL(new Blob([rec.buf], { type: rec.type || 'image/png' })); }
    catch (e) { url = ''; }
    if (!url) { img.removeAttribute('data-di'); return; }
    if (keep) keep.push(url);
    img.src = url;
    img.removeAttribute('data-di');
  };
  if (typeof IntersectionObserver !== 'function') { list.forEach(show); return; }
  const box = (root.closest && root.closest('.pv-body')) || null;
  const obs = new IntersectionObserver((entries) => {
    entries.forEach((e) => {
      if (!e.isIntersecting) return;
      obs.unobserve(e.target);
      show(e.target);
    });
  }, { root: box, rootMargin: '400px 0px' });
  list.forEach((im) => obs.observe(im));
}

/* Ссылки на показанные картинки освобождаем, когда окно закрывается. */
export function releaseDocImages(urls) {
  if (!urls || !urls.length) return;
  urls.forEach((u) => { try { URL.revokeObjectURL(u); } catch (e) {} });
  urls.length = 0;
}

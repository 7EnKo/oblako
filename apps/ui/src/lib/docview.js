/* ============================================================
   Показ документов прямо в окне: разметка текста, подсветка кода,
   страницы и файлы Word. Всё разбирается здесь же — файл берётся
   у службы как есть, разметка собирается на месте.
   ============================================================ */

import { marked } from 'marked';
import hljs from 'highlight.js/lib/common';
import 'highlight.js/styles/github-dark.css';
import JSZip from 'jszip';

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
export function renderCode(text, name) {
  const s = String(text || '');
  const lang = langOf(name);
  let val = '';
  try {
    if (s.length > HL_MAX) val = esc(s);
    else if (lang) val = hljs.highlight(s, { language: lang, ignoreIllegals: true }).value;
    else val = hljs.highlightAuto(s).value;
  } catch (e) { val = esc(s); }
  return '<pre class="hljs-block"><code class="hljs">' + val + '</code></pre>';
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

/* Как читать стили документа Word — в отдельном файле: он же нужен
   фоновому разбору, которому вся библиотека показа ни к чему. */
export { DOCX_STYLE_MAP } from './docxmap.js';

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

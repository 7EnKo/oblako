/* ============================================================
   Постраничный показ файла Word: документ рисуется так, как он свёрстан
   в самом файле — своими шрифтами, цветами, выравниванием, полями страницы
   и колонтитулами. Всё считается в браузере, ничего наружу не уходит.

   Сборка идёт в стороне от окна: сборщик отдаёт документ одним длинным
   листом, а мы режем его на страницы по высоте — так, как это сделал бы
   Word: по строке, а не по абзацу целиком. Колонтитулы повторяются на
   каждой странице, в подвале проставляется номер страницы.

   Вид документа изолирован: он живёт в отдельной области (теневой контур),
   поэтому оформление файла не может задеть само окно, а наше оформление —
   задеть документ.
   ============================================================ */
import { renderAsync } from 'docx-preview';

const SAFE_URL = /^(https?:|mailto:|blob:|#|data:image\/(png|jpe?g|gif|webp|bmp|x-emf|svg\+xml);)/i;
const DROP_TAGS = ['script', 'iframe', 'object', 'embed', 'link', 'meta', 'base', 'form', 'input', 'audio', 'video'];
const SPLIT_TAGS = { P: 1, LI: 1, H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, DT: 1, DD: 1, BLOCKQUOTE: 1, DIV: 1 };

/* В документе может встретиться что угодно: оставляем только безопасные
   ссылки, убираем обработчики и всё, что умеет исполняться. */
function clean(root) {
  DROP_TAGS.forEach((t) => Array.prototype.slice.call(root.querySelectorAll(t)).forEach((n) => {
    if (n.parentNode) n.parentNode.removeChild(n);
  }));
  Array.prototype.slice.call(root.querySelectorAll('*')).forEach((el) => {
    Array.prototype.slice.call(el.attributes).forEach((a) => {
      const name = a.name.toLowerCase();
      if (name.indexOf('on') === 0) { el.removeAttribute(a.name); return; }
      if (name === 'href' || name === 'src' || name === 'xlink:href') {
        if (!SAFE_URL.test(String(a.value || '').trim())) el.removeAttribute(a.name);
      }
      if (name === 'style' && /url\s*\(\s*['\"]?\s*(javascript|data:text)/i.test(a.value)) el.removeAttribute('style');
    });
    if (el.tagName === 'A') { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
  });
}

export function docxPageHost(el) {
  if (!el) return null;
  if (!el.__docxBox) {
    const sh = el.attachShadow({ mode: 'open' });
    const box = document.createElement('div');
    box.className = 'docx-body';
    el.__docxBox = { sh, box };
  }
  return el.__docxBox;
}

/* Освобождаем снимки, которые документ подставил ссылками: иначе они
   остались бы висеть в памяти после закрытия окна. */
export function clearDocxPage(el) {
  const h = el && el.__docxBox;
  if (!h) return;
  Array.prototype.slice.call(h.sh.querySelectorAll('img[src^="blob:"]')).forEach((im) => {
    try { URL.revokeObjectURL(im.getAttribute('src')); } catch (e) {}
  });
  try { h.sh.innerHTML = ''; } catch (e) {}
  h.box.innerHTML = '';
}

/* ---- разбиение длинного листа на страницы ---- */

/* Сколько места занято содержимым на странице (без колонтитулов). */
function usedHeight(page) {
  const a = page.a;
  const top = page.head ? (page.head.offsetTop + page.head.offsetHeight) : 0;
  const bottom = page.foot ? page.foot.offsetTop : (a.offsetTop + a.offsetHeight);
  return Math.max(0, bottom - top);
}

function trimStart(el) {
  const first = el.firstChild;
  if (first && first.nodeType === 3) first.data = first.data.replace(/^[ \t\u00a0]+/, '');
  while (el.firstChild && el.firstChild.nodeType === 1 && !el.firstChild.textContent.trim() && !el.firstChild.querySelector('img, table')) {
    el.removeChild(el.firstChild);
  }
}

/* Режем абзац по строкам: ищем, сколько знаков влезает в оставшееся место,
   и отделяем их вместе с оформлением. Возвращаем остаток или ничего. */
function splitBlockToFit(el, room) {
  if (!SPLIT_TAGS[el.tagName] || room < 24) return null;
  const box = el.getBoundingClientRect();
  if (box.height <= room) return null;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
  const nodes = [];
  let total = 0;
  while (walker.nextNode()) { nodes.push(walker.currentNode); total += walker.currentNode.data.length; }
  if (total < 80) return null;
  const pointAt = (off) => {
    let left = off;
    for (let i = 0; i < nodes.length; i++) {
      const len = nodes[i].data.length;
      if (left <= len) return [nodes[i], left];
      left -= len;
    }
    const last = nodes[nodes.length - 1];
    return [last, last.data.length];
  };
  const fitsAt = (off) => {
    const [n, o] = pointAt(off);
    const r = document.createRange();
    try { r.setStart(el, 0); r.setEnd(n, Math.max(1, o)); } catch (e) { return false; }
    return (r.getBoundingClientRect().bottom - box.top) <= room;
  };
  let lo = 1, hi = total - 1, best = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (fitsAt(mid)) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  if (best < 60) return null;
  /* Не режем слово посередине: отходим к ближайшему пробелу. */
  const [bn, bo] = pointAt(best);
  const text = bn.data;
  const space = text.lastIndexOf(' ', bo);
  let cutNode = bn, cutOff = bo;
  if (space > 0 && bo - space < 24) cutOff = space + 1;
  else if (space <= 0 && bo < 24) return null;
  const r = document.createRange();
  try { r.setStart(el, 0); r.setEnd(cutNode, cutOff); } catch (e) { return null; }
  let frag;
  try { frag = r.extractContents(); } catch (e) { return null; }
  const head = el.cloneNode(false);
  head.appendChild(frag);
  el.parentNode.insertBefore(head, el);
  trimStart(el);
  if (!el.textContent.trim() && !el.querySelector('img, table')) { el.parentNode.removeChild(el); return null; }
  return el;
}

/* Номер страницы в подвале. Сначала ищем пустое место, оставленное под номер:
   туда подставляем число. Если места нет (в файле номер — это поле, которое
   сборщик не отрисовал), дописываем номер в конец той же строки подвала, чтобы
   он стоял рядом с подписью, как в Word, а не переносился на новую строку. */
function putPageNumber(foot, n) {
  if (!foot) return;
  const cand = Array.prototype.slice.call(foot.querySelectorAll('span, div, p'))
    .filter((e) => !e.children.length && !e.textContent.trim());
  if (cand.length) { cand[cand.length - 1].textContent = String(n); return; }
  const s = document.createElement('span');
  s.textContent = String(n);
  const cells = Array.prototype.slice.call(foot.querySelectorAll('td, th'));
  const scope = cells.length ? cells[cells.length - 1] : foot;
  const blocks = Array.prototype.slice.call(scope.querySelectorAll('p, div'));
  const line = blocks.filter((e) => e.textContent.trim()).pop() || blocks[blocks.length - 1] || scope;
  line.appendChild(s);
}

/* Сборщик показывает знак сноски надстрочной строкой и ещё раз оборачивает
   её в такую же — знак выходит вложенным, и каждая сноска попадает в список
   дважды. Приводим знаки к одному и убираем повторы в списке примечаний,
   иначе в тексте стоят чётные номера, а примечания ссыпаются в кучу. */
function stripNotes(box) {
  const marks = [];
  Array.prototype.slice.call(box.querySelectorAll('sup > sup')).forEach((inner) => {
    const outer = inner.parentNode;
    if (outer && outer.parentNode) {
      /* Помечаем именно знаки сносок: обычные надстрочные (м², 10⁸) не трогаем. */
      inner.setAttribute('data-note', '1');
      marks.push(inner);
      outer.parentNode.replaceChild(inner, outer);
    }
  });
  const lists = [];
  Array.prototype.slice.call(box.querySelectorAll('section.docx')).forEach((sec) => {
    Array.prototype.slice.call(sec.children).filter((k) => k.tagName === 'OL').forEach((ol) => lists.push(ol));
  });
  const total = lists.reduce((s, o) => s + o.children.length, 0);
  if (!marks.length || total !== marks.length * 2) return;
  lists.forEach((ol) => {
    Array.prototype.slice.call(ol.children).forEach((li, i) => { if (i % 2) ol.removeChild(li); });
  });
}

function newPage(sec, art, head, foot) {
  const s = sec.cloneNode(false);
  s.classList.add('docx-pg');
  /* Шапка и подвал — соседи текста, а не его часть: у них своё место в полях
     страницы (сборщик задаёт его отступом), и от этого зависит отступ от шапки
     до первой строки. */
  const h = head ? head.cloneNode(true) : null;
  if (h) s.appendChild(h);
  const a = art.cloneNode(false);
  a.classList.add('docx-pg-flow');
  s.appendChild(a);
  const f = foot ? foot.cloneNode(true) : null;
  if (f) s.appendChild(f);
  return { s: s, a: a, head: h, foot: f };
}

/* Раскладываем содержимое одного листа по страницам высоты самого файла. */
function paginateOne(sec, docNotes, noteTaken) {
  const art = sec.querySelector('article') || sec;
  const cs = getComputedStyle(sec);
  const padT = parseFloat(cs.paddingTop) || 0;
  const padB = parseFloat(cs.paddingBottom) || 0;
  const pageH = Math.round(parseFloat(cs.minHeight) || 0) || sec.offsetHeight;
  if (!pageH || pageH < 200) return 1;
  const artKids = Array.prototype.slice.call(art.children);
  /* Шапка и подвал в собранном листе — отдельные части (теги header/footer),
     а не абзацы текста: их и берём целиком, вместе с их местом в полях. */
  const secKids = Array.prototype.slice.call(sec.children);
  const head = secKids.filter((k) => k.tagName === 'HEADER')[0]
    || secKids.filter((k) => k.classList.contains('docx_header'))[0] || null;
  const foot = secKids.filter((k) => k.tagName === 'FOOTER')[0]
    || secKids.filter((k) => k.classList.contains('docx_footer'))[0] || null;
  const blocks = artKids.filter((k) => k !== head && k !== foot);
  if (blocks.length < 2) return 1;
  /* Сноски: сборщик кладёт их отдельным списком в конец листа. Наши страницы —
     части одного листа, поэтому примечания разносим сами: каждое — на ту
     страницу, где стоит его знак, как это делает Word. */
  const noteItems = docNotes || [];
  /* Высота каждого примечания видна уже сейчас (ширина та же), а в Word
     примечания отнимают место у текста на своей странице — иначе текст
     налезал бы на них. Поэтому их высоту знаем заранее. */
  const noteHeights = noteItems.map((li) => li.offsetHeight || 0);
  const NOTES_DECOR = 19; /* поля и линия самого списка примечаний */
  const notesRoom = (page) => {
    if (!noteItems.length) return 0;
    let sum = 0;
    const seen = {};
    Array.prototype.slice.call(page.a.querySelectorAll('sup')).forEach((s) => {
      const k = parseInt(String(s.textContent || '').trim(), 10);
      if (k >= 1 && k <= noteItems.length && !seen[k]) { seen[k] = 1; sum += noteHeights[k - 1] + 2; }
    });
    return sum ? sum + NOTES_DECOR : 0;
  };
  const hHead = head && getComputedStyle(head).position !== 'absolute'
    ? Math.max(0, head.offsetHeight + (parseFloat(getComputedStyle(head).marginTop) || 0)) : 0;
  const hFoot = foot && getComputedStyle(foot).position !== 'absolute'
    ? Math.max(0, foot.offsetHeight + (parseFloat(getComputedStyle(foot).marginBottom) || 0)) : 0;
  const cap = Math.max(160, Math.round(pageH - padT - padB - hHead - hFoot));
  const pages = [];
  const home = sec.parentNode;
  /* Страницы ставим сразу в окно: только у видимых элементов считается
     высота, иначе разбивка была бы наугад. */
  const add = () => {
    const pg = newPage(sec, art, head, foot);
    if (home) home.insertBefore(pg.s, sec);
    pages.push(pg);
    return pg;
  };
  /* Высоты блоков и промежутки между ними снимаем заранее, одной раскладкой
     на весь лист: иначе на каждом блоке окно пересчитывало бы страницу
     заново, и большой документ подвешивал бы окно на секунды. */
  const n = blocks.length;
  const tops = new Array(n), bots = new Array(n), hs = new Array(n);
  for (let i = 0; i < n; i++) {
    const b = blocks[i];
    tops[i] = b.offsetTop; hs[i] = b.offsetHeight; bots[i] = tops[i] + hs[i];
  }
  let page = add();
  let firstIdx = -1;
  /* Пока содержимое страницы заведомо помещается по предварительному замеру,
     лишний раз ничего не меряем — иначе большой документ подвешивал бы окно. */
  let blind = true;
  for (let i = 0; i < n; i++) {
    let node = blocks[i];
    while (node) {
      page.a.appendChild(node);
      if (firstIdx < 0) firstIdx = i;
      const effCap = cap - notesRoom(page);
      const est = blind ? (firstIdx >= 0 ? (bots[i] - tops[firstIdx]) : hs[i]) : 0;
      if (est > 0 && est <= effCap - 8) break;
      blind = false;
      const over = usedHeight(page) - effCap;
      if (over <= 0) break;
      const only = page.a.children.length <= 1;
      if (only) {
        /* Один блок выше страницы: режем по строкам, иначе оставляем как есть. */
        const rest = splitBlockToFit(node, effCap);
        if (rest) { node = rest; page = add(); firstIdx = -1; blind = false; continue; }
        break;
      }
      page.a.removeChild(node);
      const room = cap - notesRoom(page) - usedHeight(page);
      const rest = splitBlockToFit(node, room);
      if (rest) {
        page.a.appendChild(node);
        node = rest;
        page = add();
        firstIdx = -1;
        blind = false;
        continue;
      }
      page = add();
      firstIdx = -1;
      blind = true;
    }
  }
  /* Пустая последняя страница не нужна (пустой счёт ведём без примечаний). */
  const last = pages[pages.length - 1];
  const lastUsed = last.a.children.length;
  if (pages.length > 1 && lastUsed === 0) pages.pop();
  pages.forEach((p, i) => {
    p.s.setAttribute('data-pg', String(i + 1));
    if (p.foot) putPageNumber(p.foot, i + 1);
  });
  /* Примечания ставим в низ своей страницы: знак сноски берём по её номеру. */
  if (noteItems.length) {
    /* Какое примечание уже поставлено — помним по всему документу, иначе
       соседний лист забрал бы к себе примечания предыдущего. */
    const taken = noteTaken || {};
    const place = (p, list) => {
      list.sort((x, y) => x - y);
      const ol = document.createElement('ol');
      ol.className = 'docx-notes';
      ol.setAttribute('start', String(list[0]));
      list.forEach((k) => ol.appendChild(noteItems[k - 1]));
      /* Примечания — отдельная часть листа, а не текст: в Word они всегда
         у нижнего края текста. Поэтому ставим их соседом текста и просим
         лист прижать их книзу — тогда промежуток перед ними появляется сам,
         как в Word, и при перевёрстке примечания не наедут на текст. */
      ol.style.marginTop = 'auto';
      if (p.foot) p.s.insertBefore(ol, p.foot);
      else p.s.appendChild(ol);
    };
    pages.forEach((p) => {
      const mine = [];
      Array.prototype.slice.call(p.a.querySelectorAll('sup[data-note]')).forEach((s) => {
        const k = parseInt(String(s.textContent || '').trim(), 10);
        if (k >= 1 && k <= noteItems.length && !taken[k]) { taken[k] = 1; mine.push(k); }
      });
      if (mine.length) place(p, mine);
    });
    const left = [];
    for (let k = 1; k <= noteItems.length; k++) if (!taken[k]) left.push(k);
    if (left.length) place(pages[pages.length - 1], left);
  }
  /* Собранные страницы уже на местах — убираем только длинный лист. */
  if (sec.parentNode) sec.parentNode.removeChild(sec);
  return pages.length;
}

/* Считаем страницы во всех листах документа: файл мог быть разбит разрывами
   на части, и каждую часть мы делим дальше по высоте. */
function paginate(box) {
  const list = Array.prototype.slice.call(box.querySelectorAll('section.docx'));
  if (!list.length) return 0;
  stripNotes(box);
  /* Примечания собираем по всему документу и нумеруем знаки по порядку от
     начала документа — так же, как это делает Word: номера идут подряд,
     а не начинаются заново на каждой странице. */
  const notes = [];
  list.forEach((sec) => {
    Array.prototype.slice.call(sec.children).filter((k) => k.tagName === 'OL')
      .forEach((ol) => Array.prototype.slice.call(ol.children).forEach((li) => notes.push(li)));
  });
  Array.prototype.slice.call(box.querySelectorAll('article sup[data-note]')).forEach((s, i) => { s.textContent = String(i + 1); });
  let total = 0;
  const takenAll = {};
  list.forEach((sec) => { total += paginateOne(sec, notes, takenAll) || 1; });
  return total;
}

/* Оформление, которое правим у себя: сборщик оставляет вокруг листа серую
   подложку, а нам нужен чистый лист на фоне окна. Заодно задаём вид правкам
   рецензента — чтобы страницы Word и упрощённый вид показывали одно и то же. */
function calmStyles(h) {
  const st = document.createElement('style');
  st.textContent = '.docx-wrapper{background:transparent !important;padding:0 !important}' +
    '.docx-wrapper>section.docx{margin:0 auto 12px !important}' +
    '.docx-wrapper>section.docx:last-child{margin-bottom:0 !important}' +
    'ins{text-decoration:none;background:rgba(61,220,132,.12);border-bottom:1px solid rgba(61,220,132,.55);border-radius:3px}' +
    'del{color:#e08a84;text-decoration:line-through;opacity:.85}' +
    '.docx-norev ins{background:none;border-bottom:0}' +
    '.docx-norev del{display:none}' +
    '.docx-notes{margin:10px 0 0;padding:8px 0 0 0;border-top:1px solid #cfcfcf;font-size:11px;line-height:1.35;color:#333;list-style:none}' +
    '.docx-notes li{margin:2px 0}';
  h.sh.appendChild(st);
}

/* Показать или скрыть правки рецензента в постраничном виде: сам текст
   правок уже отрисован, меняем только его вид и видимость. */
export function setDocxPageRevisions(el, on) {
  const h = el && el.__docxBox;
  if (!h || !h.box) return;
  try { h.box.classList.toggle('docx-norev', !on); } catch (e) { /* нет страниц — нечего переключать */ }
}

/* Собираем документ так, как он свёрстан в файле: своим оформлением, своими
   колонтитулами. По этой сборке и режем страницы — вид «как в Word». */
export async function renderDocxBody(bytes, el) {
  const h = docxPageHost(el);
  if (!h) return null;
  const t0 = performance.now();
  try { h.sh.innerHTML = ''; h.box = document.createElement('div'); h.box.className = 'docx-body'; } catch (e) {}
  try {
    await renderAsync(bytes, h.box, h.sh, {
      inWrapper: true,
      breakPages: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      renderComments: false,
      /* Правки рецензента рисуем всегда, их вид и видимость переключаем
         отдельно — иначе страницы Word и упрощённый вид расходились бы. */
      renderChanges: true,
      useBase64URL: false,
      className: 'docx'
    });
  } catch (e) { return { ok: false, pages: 0, ms: Math.round(performance.now() - t0) }; }
  clean(h.box);
  if (!h.box.parentNode) h.sh.appendChild(h.box);
  calmStyles(h);
  const sheets = h.box.querySelectorAll('section.docx').length;
  const nodes = h.box.querySelectorAll('*').length;
  return { ok: sheets > 0 || nodes > 0, sheets, nodes, ms: Math.round(performance.now() - t0) };
}

/* Разбиваем собранный документ на страницы по высоте листа. Возвращаем число
   страниц (0 — не вышло). Место показа должно быть в окне: иначе высоты нули. */
export function paginateDocxHost(el) {
  const h = el && el.__docxBox;
  if (!h) return 0;
  try { return paginate(h.box) || 0; } catch (e) { return 0; }
}

/* Переход к нужной странице: показываем её сверху окна. */
export function showDocxPage(el, n, scroller) {
  const h = el && el.__docxBox;
  if (!h || !scroller) return false;
  const list = h.box.querySelectorAll('section.docx');
  const page = list[n];
  if (!page) return false;
  const r = page.getBoundingClientRect();
  const b = scroller.getBoundingClientRect();
  scroller.scrollTop += r.top - b.top - 10;
  return true;
}

/* Которая страница сейчас сверху окна. */
export function docxPageAt(el, scroller) {
  const h = el && el.__docxBox;
  if (!h || !scroller) return -1;
  const list = h.box.querySelectorAll('section.docx');
  if (!list.length) return -1;
  const b = scroller.getBoundingClientRect();
  let best = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i].getBoundingClientRect().top - b.top <= 12) best = i; else break;
  }
  return best;
}

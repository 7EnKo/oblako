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
import JSZip from 'jszip';
import { docxEquations, applyEquations } from './omml.js';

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

/* Где кончается текстовое поле листа: до этой черты умещаем текст,
   оставляя место подвал. Считаем в координатах окна — теми же, какими
   измеряем строки при переносе. */
function textBottom(page) {
  const s = page.s;
  const cs = getComputedStyle(s);
  const r = s.getBoundingClientRect();
  let b = r.top + s.offsetHeight - (parseFloat(cs.paddingBottom) || 0);
  if (page.foot && page.foot !== s) {
    const fcs = getComputedStyle(page.foot);
    b -= page.foot.offsetHeight + (parseFloat(fcs.marginTop) || 0) + (parseFloat(fcs.marginBottom) || 0);
  }
  return b;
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
/* Таблица, которая не влезла в лист: Word переносит её по строкам, а строку
   заголовка (если она помечена) повторяет на новом листе. Возвращаем ту часть
   таблицы, что уходит на следующий лист, или ничего, если таблица влезла. */
function splitTableToFit(table, room) {
  const all = Array.prototype.slice.call(table.rows || []);
  if (all.length < 3) return null;
  const top = table.getBoundingClientRect().top;
  const repeat = table.getAttribute('data-thead') === '1' ? 1 : 0;
  let fit = 0;
  for (let i = repeat; i < all.length; i++) {
    if (all[i].getBoundingClientRect().bottom - top <= room) fit = i + 1; else break;
  }
      if (fit <= repeat) return null;   /* ничего целого не влезло — весь блок дальше */
  if (fit >= all.length) return null;       /* всё влезло */
  const rest = table.cloneNode(true);
  const cl = Array.prototype.slice.call(rest.rows || []);
  for (let i = all.length - 1; i >= 0; i--) {
    if (i >= fit) {
      if (all[i].parentNode) all[i].parentNode.removeChild(all[i]);
    } else if (i >= repeat && cl[i] && cl[i].parentNode) {
      cl[i].parentNode.removeChild(cl[i]);
    }
  }
  return rest;
}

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
function putPageNumber(bar, n, allowAppend) {
  if (!bar) return;
  /* Куда номер уже поставлен — помним пометкой: показ может перебираться
     заново, и второй заход не должен ставить номер ещё раз. */
  const known = bar.querySelector('[data-pg-num]');
  if (known) { known.textContent = String(n); return; }
  const cand = Array.prototype.slice.call(bar.querySelectorAll('span, div, p'))
    .filter((e) => !e.children.length && !e.textContent.trim());
  if (cand.length) {
    const el = cand[cand.length - 1];
    el.textContent = String(n);
    el.setAttribute('data-pg-num', '1');
    return;
  }
  /* В шапке места под номер нет — значит, в файле его там и нет: чужой номер
     не дописываем, иначе он появится там, где в Word его не видно. */
  if (allowAppend === false) return;
  const s = document.createElement('span');
  s.textContent = String(n);
  s.setAttribute('data-pg-num', '1');
  const cells = Array.prototype.slice.call(bar.querySelectorAll('td, th'));
  const scope = cells.length ? cells[cells.length - 1] : bar;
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
  /* Знак сноски сборщик рисует надстрочным по-разному: если в файле у знака
     задан надстрочный вид, выходит «sup внутри sup», а если нет — один sup
     с номером. Второй случай мы раньше не узнавали, и тогда весь блок сносок
     пропадал со страницы: знаки без пометки, примечания некуда поставить.
     Узнаём такие знаки по номерам, которые дал сам сборщик, и сверяем их
     число с числом сносок в файле — так обычные надстрочные (м², 10⁸) не задеты. */
  if (!marks.length && docxNoteIds.length) {
    const want = docxNoteIds.length;
    const cand = Array.prototype.slice.call(box.querySelectorAll('sup')).filter((s) =>
      !(s.parentElement && s.parentElement.closest('sup')) &&
      /^[0-9]+$/.test(String(s.textContent || '').trim()));
    const head = cand.slice(0, want);
    const nums = head.map((s) => parseInt(String(s.textContent || '').trim(), 10));
    if (nums.length === want && nums[0] === 1 && nums.every((v) => v >= 1 && v <= want)) {
      head.forEach((s) => { s.setAttribute('data-note', '1'); marks.push(s); });
    }
  }
  const lists = [];
  Array.prototype.slice.call(box.querySelectorAll('section.docx')).forEach((sec) => {
    Array.prototype.slice.call(sec.children).filter((k) => k.tagName === 'OL').forEach((ol) => lists.push(ol));
  });
  const total = lists.reduce((s, o) => s + o.children.length, 0);
  if (!marks.length || total < marks.length) return;
  /* В части файлов сборщик отдаёт по два узла на примечание — лишний убираем;
     в остальных узлов ровно по числу сносок, и трогать список не нужно. */
  if (total === marks.length * 2) {
    lists.forEach((ol) => {
      Array.prototype.slice.call(ol.children).forEach((li, i) => { if (i % 2) ol.removeChild(li); });
    });
  }
  /* Знак в тексте и само примечание связаны номером записи в файле, но Word
     нумерует примечания по месту знака в тексте: порядок списка — тот же, что у
     знаков, и номер у каждого примечания свой. Номера записей могут идти
     вразнобой (в тестовом файле знаки стоят 1, 2, 3, 5, 4), поэтому по ним
     список не перестраиваем — берём порядок знаков, как его отдаёт сборщик. */
  const items = [];
  lists.forEach((ol) => Array.prototype.slice.call(ol.children).forEach((li) => items.push(li)));
  items.forEach((li, i) => {
    /* Место знака в тексте: сборщик отдаёт примечания по одному на знак и в том
       же порядке, поэтому место в списке до перестановки и есть место знака. */
    li.setAttribute('data-note-pos', String(i + 1));
    if (docxNoteIds[i] !== undefined) li.setAttribute('data-note-id', String(docxNoteIds[i]));
  });
  const shown = items.slice();
  shown.forEach((li, n) => {
    const p = li.querySelector('p') || li;
    /* Номер внутри примечания: в одних файлах он пустой, в других уже стоит
       знаком — как в Word, где знак сноски повторяется и в самом примечании.
       Пустой убираем и ставим свой номер; готовый знак оставляем как есть,
       иначе номер задваивался бы. */
    const sup = p.querySelector('sup');
    let hasNum = false;
    if (sup) {
      const t = String(sup.textContent || '').trim();
      let pre = '';
      const walk = (node) => {
        for (let c = node.firstChild; c; c = c.nextSibling) {
          if (c === sup) return true;
          if (c.nodeType === 3) pre += c.nodeValue || '';
          else if (walk(c)) return true;
        }
        return false;
      };
      walk(p);
      if (!pre.replace(/\s+/g, '')) {
        if (!t) { if (sup.parentNode) sup.parentNode.removeChild(sup); }
        else if (/^[0-9]+$/.test(t)) hasNum = true;
      }
    }
    if (!hasNum && !p.querySelector('.docx-note-num')) {
      const num = document.createElement('span');
      num.className = 'docx-note-num';
      num.textContent = (n + 1) + ' ';
      p.insertBefore(num, p.firstChild);
    }
  });
  const holder = lists[0];
  lists.slice(1).forEach((ol) => { if (ol.parentNode) ol.parentNode.removeChild(ol); });
  shown.forEach((li) => holder.appendChild(li));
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
  /* Лист с колонками делим не по высоте строк: колонки сами разводят текст
     по столбцам и вниз, а линейный пересчёт высоты их не видит. Такой лист
     оставляем целым — в Word он тоже один. */
  if ((parseInt(getComputedStyle(art).columnCount, 10) || 1) > 1) return 1;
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
  /* Место примечания в списке берём по его номеру в файле: тогда знак в тексте
     и само примечание сходятся, даже если порядок в файле не тот. */
  const rank = {};
  const byPos = {};
  noteItems.forEach((li, i) => {
    const pos = li.getAttribute('data-note-pos');
    if (pos) { byPos[pos] = li; rank[pos] = i + 1; } /* i+1 — номер в готовом списке */
  });
  const idsOn = (page) => {
    const seen = {}; const out = [];
    Array.prototype.slice.call(page.a.querySelectorAll('sup')).forEach((s) => {
      const id = s.getAttribute('data-note-id') || String(s.textContent || '').trim();
      if (byPos[id] && !seen[id]) { seen[id] = 1; out.push(id); }
    });
    return out;
  };
  const notesRoom = (page) => {
    if (!noteItems.length) return 0;
    const ids = idsOn(page);
    if (!ids.length) return 0;
    let sum = 0;
    ids.forEach((id) => { sum += noteHeights[rank[id] - 1] + 2; });
    return sum + NOTES_DECOR;
  };
  /* Таблицу режем по строкам, обычный абзац — по строкам текста. */
  const splitByType = (el, room) => {
    const tbl = el.tagName === 'TABLE' ? el
      : (el.querySelectorAll && el.querySelectorAll('table').length === 1 ? el.querySelector('table') : null);
    if (tbl && tbl.querySelector('tr')) return splitTableToFit(tbl, room);
    return splitBlockToFit(el, room);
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
        const rest = splitByType(node, effCap);
        if (rest) { node = rest; page = add(); firstIdx = -1; blind = false; continue; }
        break;
      }
      /* Сколько места осталось — считаем по низу текстового поля листа, но сам
         блок на время замера возвращаем в лист: у невидимого не видно размеров. */
      const nodeTop = node.getBoundingClientRect().top;
      page.a.removeChild(node);
      const room = textBottom(page) - notesRoom(page) - nodeTop;
      page.a.appendChild(node);
      const rest = splitByType(node, room);
      if (rest) {
        node = rest;
        page = add();
        firstIdx = -1;
        blind = false;
        continue;
      }
      page.a.removeChild(node);
      page = add();
      firstIdx = -1;
      blind = true;
    }
  }
  /* Правило Word «не отрывать от следующего»: абзац с этой пометкой не
     остаётся один в низу листа — уезжает на следующий вместе со следующим.
     Переносим такие хвосты листов и, если лист от этого переполнился,
     уводим дальше уже его хвост. */
  const keepOf = (el) => el && el.getAttribute && el.getAttribute('data-keep') === '1';
  if (pages.length > 1) {
    for (let p = 0; p < pages.length && p < 100; p++) {
      let cur = pages[p];
      let guard = 0;
      while (guard++ < 40) {
        const list = Array.prototype.slice.call(cur.a.children);
        if (list.length < 2) break;
        /* Только правило-«не отрывать»: переполнением занимается основная раскладка. */
        if (!keepOf(list[list.length - 1])) break;
        const hasKeepTail = true;
        const over = false;
        /* Сначала смотрим, что переносить, и только потом берём новый лист:
           иначе мог бы остаться пустой лист. */
        let k = list.length;
        while (k > 0 && keepOf(list[k - 1])) k--;
        if (k === list.length) k = list.length - 1;
        if (k <= 0) break;
        const to = pages[p + 1] || add();
        list.slice(k).forEach((el) => to.a.insertBefore(el, to.a.firstChild));
        if (hasKeepTail) break;
        cur = to;
      }
    }
  }
  /* Пустая последняя страница не нужна (пустой счёт ведём без примечаний). */
  const last = pages[pages.length - 1];
  const lastUsed = last.a.children.length;
  if (pages.length > 1 && lastUsed === 0) {
    const dead = pages.pop();
    if (dead.s.parentNode) dead.s.parentNode.removeChild(dead.s);
  }
  pages.forEach((p, i) => {
    p.s.setAttribute('data-pg', String(i + 1));
    if (p.foot) putPageNumber(p.foot, i + 1);
  });
  /* Примечания ставим в низ своей страницы: знак сноски берём по её номеру. */
  if (noteItems.length) {
    /* Какое примечание уже поставлено — помним по всему документу, иначе
       соседний лист забрал бы к себе примечания предыдущего. */
    const taken = noteTaken || {};
    const place = (p, ids) => {
      ids.sort((a, b) => rank[a] - rank[b]);
      const ol = document.createElement('ol');
      ol.className = 'docx-notes';
      ol.setAttribute('start', String(rank[ids[0]]));
      ids.forEach((id) => ol.appendChild(byPos[id]));
      /* Примечания — отдельная часть листа, а не текст: в Word они всегда
         у нижнего края текста. Поэтому ставим их соседом текста и просим
         лист прижать их книзу — тогда промежуток перед ними появляется сам,
         как в Word, и при перевёрстке примечания не наедут на текст. */
      ol.style.marginTop = 'auto';
      if (p.foot) p.s.insertBefore(ol, p.foot);
      else p.s.appendChild(ol);
    };
    pages.forEach((p) => {
      const mine = idsOn(p).filter((id) => !taken[id]);
      mine.forEach((id) => { taken[id] = 1; });
      if (mine.length) place(p, mine);
    });
    const left = [];
    noteItems.forEach((li) => {
      const pos = li.getAttribute('data-note-pos');
      if (pos && !taken[pos]) left.push(pos);
    });
    if (left.length) place(pages[pages.length - 1], left);
  }
  /* Собранные страницы уже на местах — убираем только длинный лист. */
  if (sec.parentNode) sec.parentNode.removeChild(sec);
  return pages.length;
}

/* Номера строк в поле листа. Word печатает номер у каждой N-й строки
   (lnNumType) сплошным счётом от начала документа; номер стоит у самого края
   текста, а у колонок — в промежутке перед своей колонкой. Считаем строки по
   уже разложенным страницам: так счёт сходится с тем, что видно. */
function lineBoxesIn(b, arTop, lh) {
  const tops = [];
  if (b.tagName === 'TABLE') {
    /* Строки таблицы — тоже строки текста: считаем их по высоте ряда. */
    Array.prototype.slice.call(b.rows || []).forEach((r) => {
      const rr = r.getBoundingClientRect();
      const cell = r.cells && r.cells[0];
      const clh = cell ? (parseFloat(getComputedStyle(cell).lineHeight) || lh || 0) : (lh || 0);
      const n = clh > 0 ? Math.max(1, Math.round(rr.height / clh)) : 1;
      for (let k = 0; k < n; k++) tops.push(rr.top - arTop + k * (clh || rr.height / n));
    });
    return tops;
  }
  try {
    const rg = document.createRange();
    rg.selectNodeContents(b);
    const rects = rg.getClientRects();
    const seen = {};
    for (let i = 0; i < rects.length; i++) {
      const q = rects[i];
      if (q.width < 0.5 || q.height < 0.5) continue;
      const t = Math.round((q.top - arTop) * 2) / 2;
      if (!seen[t]) { seen[t] = 1; tops.push(t); }
    }
  } catch (e) { /* мера не вышла — посчитаем блок одной строкой */ }
  if (!tops.length) {
    const bt = b.getBoundingClientRect().top - arTop;
    const h = b.offsetHeight || 0;
    if (lh > 0 && h > 0) {
      const n = Math.max(1, Math.round(h / lh));
      for (let k = 0; k < n; k++) tops.push(bt + k * lh);
    } else tops.push(bt);
  }
  tops.sort((x, y) => x - y);
  return tops;
}

/* Нумерация строк — свойство раздела: Word показывает номера только там, где
   её включил сам файл, и считает строки этой же части — соседние части, где
   номера не показываются, в счёт не идут. Строки внутри таблиц тоже не в счёт,
   как и в Word. */
function lineNumbers(box) {
  const cfgs = docxLineNums;
  if (!cfgs || !cfgs.length) return;
  let secs = [];
  try { secs = Array.prototype.slice.call(box.querySelectorAll('section.docx')); } catch (e) { return; }
  const cfgOf = (s) => {
    const i = parseInt(s.getAttribute('data-sec'), 10);
    return (i >= 0 && i < cfgs.length) ? cfgs[i] : null;
  };
  let counter = 0;   /* сколько строк прошло в части с нумерацией */
  let prevSec = null;
  secs.forEach((s) => {
    if (s.classList.contains('docx-blank')) return;
    const cfg = cfgOf(s);
    /* Нет у части нумерации — нет и счёта: строки такой части в счёт не идут. */
    if (!cfg) return;
    const countBy = Math.max(1, cfg.countBy || 1);
    const start = Math.max(0, cfg.start || 1);
    const dist = Math.round((cfg.distance || 360) / 15);
    const sid = s.getAttribute('data-sec');
    const restart = String(cfg.restart || 'continuous');
    if (restart === 'newPage') counter = 0;
    else if (restart === 'newSection' && sid !== prevSec) counter = 0;
    prevSec = sid;
    const art = s.querySelector('article');
    if (!art) return;
    let ar, cs, sr;
    try { ar = art.getBoundingClientRect(); cs = getComputedStyle(art); sr = s.getBoundingClientRect(); } catch (e) { return; }
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const cols = parseInt(cs.columnCount, 10) || 1;
    const gap = parseFloat(cs.columnGap) || 0;
    const innerW = Math.max(1, ar.width - padL - padR);
    const colW = cols > 1 ? (innerW - (cols - 1) * gap) / cols : innerW;
    const step = colW + gap;
    const dx = ar.left - sr.left + padL;
    const dy = ar.top - sr.top;
    const marks = [];
    Array.prototype.slice.call(art.children).forEach((b) => {
      const lh = parseFloat(getComputedStyle(b).lineHeight) || 0;
      let col = 0;
      try { col = cols > 1 ? Math.round((b.getBoundingClientRect().left - ar.left - padL) / step) : 0; } catch (e) { col = 0; }
      if (col < 0) col = 0;
      if (col > cols - 1) col = cols - 1;
      /* Строки таблицы в счёт не идут: Word их не нумерует. */
      if (b.tagName === 'TABLE') return;
      const tops = lineBoxesIn(b, ar.top, lh);
      let hStep = lh;
      if (tops.length > 1) hStep = (tops[tops.length - 1] - tops[0]) / (tops.length - 1);
      else if (!hStep) hStep = 16;
      tops.forEach((t) => {
        counter += 1;
        const n = start + counter - 1;
        if (n % countBy === 0) marks.push([dy + t, dx + col * step, n, hStep]);
      });
    });
    if (!marks.length) return;
    try { if (getComputedStyle(s).position === 'static') s.style.position = 'relative'; } catch (e) { /* не беда */ }
    marks.forEach((m) => {
      const sp = document.createElement('span');
      sp.className = 'docx-ln';
      sp.textContent = String(m[2]);
      sp.style.top = Math.round(m[0]) + 'px';
      sp.style.left = Math.round(m[1] - dist) + 'px';
      sp.style.lineHeight = Math.round(m[3]) + 'px';
      s.appendChild(sp);
    });
  });
}
/* Считаем страницы во всех листах документа: файл мог быть разбит разрывами
   на части, и каждую часть мы делим дальше по высоте. */
function paginate(box) {
  const list = Array.prototype.slice.call(box.querySelectorAll('section.docx'));
  if (!list.length) return 0;
  /* К какой части файла относится каждый лист сборщика: у частей бывают свои
     свойства (например, нумерация строк), а лист может быть разбит на
     страницы — все его страницы должны помнить свою часть. Листов у сборщика
     может выйти больше, чем частей в файле, поэтому сличаем их по размеру. */
  try {
    const sizes = docxSectSizes || [];
    let si = 0;
    list.forEach((s) => {
      const w = Math.round(s.offsetWidth), h = Math.round(s.offsetHeight);
      let found = -1;
      for (let j = si; j < sizes.length; j++) {
        const z = sizes[j];
        if (z && Math.abs(z[0] - w) <= 8 && Math.abs(z[1] - h) <= 8) { found = j; break; }
      }
      if (found >= 0) { si = found; s.setAttribute('data-sec', String(found)); }
    });
  } catch (e) { /* без пометки части нумерации строк не будет */ }
  stripNotes(box);
  /* Примечания собираем по всему документу и нумеруем знаки по порядку от
     начала документа — так же, как это делает Word: номера идут подряд,
     а не начинаются заново на каждой странице. */
  const notes = [];
  list.forEach((sec) => {
    Array.prototype.slice.call(sec.children).filter((k) => k.tagName === 'OL')
      .forEach((ol) => Array.prototype.slice.call(ol.children).forEach((li) => notes.push(li)));
  });
  Array.prototype.slice.call(box.querySelectorAll('article sup[data-note]')).forEach((s, i) => {
    s.setAttribute('data-note-id', String(i + 1));
    s.textContent = String(i + 1);
  });
  let total = 0;
  const takenAll = {};
  list.forEach((sec) => { total += paginateOne(sec, notes, takenAll) || 1; });
  /* Номер страницы — общий счёт по всему документу: файл может быть нарезан
     разрывами на части, и Word продолжает нумерацию через них, а не начинает
     заново у каждой части. Ставим номер и в подвал, и в шапку — сверху он тоже
     бывает. */
  const sheets = Array.prototype.slice.call(box.querySelectorAll('section.docx'))
    .filter((s) => !s.classList.contains('docx-blank'));
  sheets.forEach((s, i) => {
    s.setAttribute('data-pg', String(i + 1));
    Array.prototype.slice.call(s.children)
      .filter((k) => k.tagName === 'HEADER' || k.tagName === 'FOOTER')
      .forEach((bar) => {
        if (bar.tagName === 'HEADER') { if (docxHeadNum) putPageNumber(bar, i + 1, false); }
        else putPageNumber(bar, i + 1, true);
      });
  });
  try { lineNumbers(box); } catch (e) { /* без номеров строк текст тоже виден */ }
  return total;
}

/* Примечания рецензента: Word выделяет кусок, к которому оставлено примечание,
   розовой подложкой, обрамляет его тонкими полосками по краям и ставит рядом
   знак с подписью автора — [Р1]. Сборщик ничего из этого не рисует, поэтому
   метки в тексте расставляем сами — по разметке файла. */
function docxComments(box) {
  if (!box) return;
  /* Разбиваем текстовые узлы по меткам: каждая метка встаёт на своё место
     пустой пометкой, а сам знак метки из текста убирается. */
  const split = (m) => {
    const re = new RegExp('\u00a7CM' + m + '(\\d+)\u00a7', 'g');
    const nodes = [];
    const w = document.createTreeWalker(box, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = w.nextNode())) if (n.data.indexOf('\u00a7CM' + m) >= 0) nodes.push(n);
    nodes.forEach((t) => {
      const parts = t.data.split(re);
      if (parts.length < 3) return;
      const frag = document.createDocumentFragment();
      for (let i = 0; i < parts.length; i++) {
        if (i % 2) {
          const sp = document.createElement('span');
          sp.setAttribute('data-cm', m + parts[i]);
          frag.appendChild(sp);
        } else if (parts[i]) frag.appendChild(document.createTextNode(parts[i]));
      }
      if (t.parentNode) t.parentNode.replaceChild(frag, t);
    });
  };
  split('S');
  split('E');
  const ids = [];
  Array.prototype.slice.call(box.querySelectorAll('[data-cm]')).forEach((sp) => {
    const k = sp.getAttribute('data-cm').slice(1);
    if (ids.indexOf(k) < 0) ids.push(k);
  });
  const blockOf = (el) => el && el.closest && el.closest('p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote');
  ids.forEach((id) => {
    const S = box.querySelector('[data-cm="S' + id + '"]');
    const E = box.querySelector('[data-cm="E' + id + '"]');
    if (!S || !E) return;
    const meta = docxCommentMeta[id] || {};
    /* Подсвечиваем кусок, когда его начало и конец в одном абзаце — так он
       размечен в файле и так виден в Word. Разметка через несколько абзацев
       встречается в книгах; там знак всё равно встанет, а подложки не будет. */
    if (blockOf(S) && blockOf(S) === blockOf(E)) {
      try {
        const r = document.createRange();
        r.setStartAfter(S);
        r.setEndBefore(E);
        const wrap = document.createElement('span');
        wrap.className = 'docx-comment';
        wrap.appendChild(r.extractContents());
        r.insertNode(wrap);
      } catch (e) { /* без подложки знак всё равно поставим */ }
    }
    /* Знак примечания — сразу после куска, как в Word: [Р1]. */
    const mk = document.createElement('span');
    mk.className = 'docx-comment-mark';
    mk.textContent = '[' + (meta.initials || '\u0420') + (meta.n || id) + ']';
    if (E.parentNode) E.parentNode.insertBefore(mk, E.nextSibling);
    if (S.parentNode) S.parentNode.removeChild(S);
    if (E.parentNode) E.parentNode.removeChild(E);
  });
}

/* Оформление, которое правим у себя: сборщик оставляет вокруг листа серую
   подложку, а нам нужен чистый лист на фоне окна. Заодно задаём вид правкам
   рецензента — так, как их показывает сам Word: и вставка, и удаление идут
   красным цветом рецензента, вставка подчёркнута, удаление зачёркнуто,
   а примечание выделено розовой подложкой с тонкими полосками по краям. */
function calmStyles(h) {
  const st = document.createElement('style');
  st.textContent = '.docx-wrapper{background:transparent !important;padding:0 !important}' +
    '.docx-wrapper>section.docx{margin:0 auto 12px !important}' +
    '.docx-wrapper>section.docx:last-child{margin-bottom:0 !important}' +
    'ins{color:#D13438;text-decoration:underline;background:none;border:0}' +
    'del{color:#D13438;text-decoration:line-through;opacity:1}' +
    '.docx-comment{background:#F8DCDD;border-left:1px solid #D13438;border-right:1px solid #D13438}' +
    '.docx-comment-mark{color:#D13438}' +
    '.docx-norev ins{color:inherit;text-decoration:none}' +
    '.docx-norev del{display:none}' +
    '.docx-norev .docx-comment{background:none;border:0}' +
    '.docx-norev .docx-comment-mark{display:none}' +
    '.docx-notes{margin:10px 0 0;padding:7px 0 0 0;border:0;' +
    /* Разделитель сносок в Word — короткая тёмная черта у левого края,
       а не серая линия во всю ширину столбца. */
    'background-image:linear-gradient(#000,#000);background-repeat:no-repeat;' +
    'background-size:25% 2px;background-position:0 0;' +
    'font-size:11px;line-height:1.35;color:#333;list-style:none}' +
    '.docx-notes li{margin:2px 0}' +
    /* Номер примечания — тот же надстрочный знак, что в Word, а не цифра в строку */
    '.docx-note-num{vertical-align:super;font-size:.72em;line-height:0}' +
    '.docx-eq{display:block;text-align:center}' +
    '.docx-eq math{font-size:1em;line-height:1.1;margin:0}' +
    /* Номер строки в поле листа: стоит у самого края текста, справа от него */
    '.docx-ln{position:absolute;display:block;white-space:nowrap;pointer-events:none;' +
    'font-size:inherit;color:inherit;transform:translateX(-100%)}' +
    /* Word: у стиля «Подзаголовок» задана разрядка символов 0,75 пт (w:spacing=15) */
    '.docx_subtitle{letter-spacing:1px}' +
    /* Word: у заголовка задана разрядка 0,25 пт (w:spacing=5), а «одинарная»
       строка считается по метрике шрифта темы (Cambria) — она выше нашей */
    '.docx_title{letter-spacing:.33px}' +
    /* Word/LO считают «одинарную» строку заголовка по метрике шрифта темы
       (Cambria выше Calibri), поэтому высота строки задаётся множителем, а не 1 */
    '.docx_title{line-height:1.355 !important}' +
    '.docx_title>*{line-height:inherit !important}';
  h.sh.appendChild(st);
}

/* Знак маркера списка Word берёт из шрифта Symbol — в системе такого шрифта
   нет, и на месте маркера появляется пустой квадрат. Заменяем такие знаки на
   обычный, всем доступный, и берём для них обычный шрифт. */
/* Шрифт кода в файле часто назван Consolas — в системе его может не быть,
   и подставляется обычный, а не одинаково широкий шрифт: столбик кода выходит
   заметно уже, чем в Word. Проверяем ровность знаков у самого названия и,
   если шрифт неодинаковый, берём системный равноширинный. */
const MONO_NAME = /consolas|courier|lucida console|monaco|menlo|andale mono|dejavu sans mono|liberation mono|source code|monospace/i;
function monoFonts(box) {
  try {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;left:-9999px;top:0;white-space:pre;visibility:hidden;';
    box.appendChild(probe);
    const width = (text, ff, fs) => {
      probe.style.fontFamily = ff;
      probe.style.fontSize = fs;
      probe.textContent = text;
      return probe.getBoundingClientRect().width;
    };
    if (Math.abs(width('iiiiiiiiii', 'monospace', '10pt') - width('MMMMMMMMMM', 'monospace', '10pt')) > 0.6) {
      box.removeChild(probe);
      return;
    }
    const seen = {};
    Array.prototype.slice.call(box.querySelectorAll('[style*="font-family"]')).forEach((s) => {
      const ff = s.style.fontFamily;
      if (!ff || !MONO_NAME.test(ff)) return;
      const fs = getComputedStyle(s).fontSize;
      const key = ff + '|' + fs;
      if (seen[key] === undefined) {
        seen[key] = Math.abs(width('iiiiiiiiii', ff, fs) - width('MMMMMMMMMM', ff, fs)) < 0.6;
      }
      if (!seen[key]) s.style.fontFamily = 'monospace';
    });
    box.removeChild(probe);
  } catch (e) { /* без этой правки текст кода просто чуть уже */ }
}

function fixSymbolMarks(root) {
  try {
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = walk.nextNode())) {
      const t = n.data || '';
      let pua = false;
      for (let i = 0; i < t.length; i++) {
        const c = t.charCodeAt(i);
        if (c >= 0xf000 && c <= 0xf0ff) { pua = true; break; }
      }
      if (!pua && !(t.length <= 2 && /[\u00a7\u00b7]/.test(t))) continue;
      const el = n.parentElement;
      if (!el) continue;
      const ff = (el.getAttribute('style') || '') + ' ' + (getComputedStyle(el).fontFamily || '');
      if (!/Symbol|Wingdings|Webdings/i.test(ff)) continue;
      n.data = t.replace(/\uf0b7/g, '\u2022').replace(/\uf0a7/g, '\u2022')
        .replace(/^\s*[\u00a7\u00b7]\s*$/, '\u2022');
      el.style.fontFamily = "'Segoe UI',Arial,sans-serif";
    }
  } catch (e) { /* без правки тоже видно */ }
}

/* Межстрочный интервал в файле задан кратно «одинарному» — а «одинарный» Word
   считает по самому шрифту, а не по размеру буквы, как это делает окно.
   Поэтому строки у нас выходят плотнее, чем в Word, и к низу листа расхождение
   накапливается. Считаем высоту «одинарной» строки по шрифту и возвращаем
   строке её настоящую высоту, сохраняя кратность из файла. */
const natCache = {};
function naturalPx(fontFamily, fontSize) {
  const key = fontFamily + '|' + fontSize;
  if (natCache[key]) return natCache[key];
  const s = document.createElement('span');
  s.setAttribute('style', 'position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;' +
    'font-family:' + fontFamily + ';font-size:' + fontSize + 'px;line-height:normal;');
  s.textContent = 'Hgй';
  document.body.appendChild(s);
  const h = s.getBoundingClientRect().height || 0;
  s.remove();
  natCache[key] = h;
  return h;
}

function fitLineHeights(root) {
  try {
    const els = [root].concat(Array.prototype.slice.call(root.querySelectorAll('*')));
    /* Сначала снимаем все размеры, потом ставим: иначе поставленный размер
       унаследуется детьми и будет умножен во второй раз. */
    const plan = [];
    els.forEach((el) => {
      /* заголовок: высоту строки задаём готовым множителем, не пересчитываем */
      if (el.classList && el.classList.contains('docx_title')) return;
      if (el.closest && el.closest('.docx-eq')) return;
      const cs = getComputedStyle(el);
      const lh = parseFloat(cs.lineHeight);
      const fs = parseFloat(cs.fontSize);
      if (!lh || !fs || cs.lineHeight === 'normal') return;
      const nat = naturalPx(cs.fontFamily, fs);
      if (!nat) return;
      const r = nat / fs;
      if (r < 0.95 || r > 1.8) return;
      plan.push([el, Math.round(lh * r * 100) / 100]);
    });
    plan.forEach(([el, v]) => { el.style.lineHeight = v + 'px'; });
  } catch (e) { /* без правки текст тоже виден */ }
}

/* В Word у части стилей задано «не добавлять отбивку между соседними абзацами
   того же стиля» — так списки идут плотной колонкой без промежутков. Сборщик
   этого не делает: каждый пункт получает отбивку и список разъезжается.
   Ставим то же правило по файлу: у соседа того же стиля отбивки нет. */
function contextSpacing(root) {
  if (!docxCtx.length) return;
  try {
    Array.prototype.slice.call(root.querySelectorAll('section.docx > article')).forEach((art) => {
      const kids = Array.prototype.slice.call(art.children);
      for (let i = 0; i < kids.length - 1; i++) {
        const mine = String(kids[i].className).split(/\s+/)
          .filter((c) => /^docx_[a-z0-9]+$/.test(c) && docxCtx.indexOf(c.slice(5)) >= 0);
        if (!mine.length) continue;
        const next = String(kids[i + 1].className).split(/\s+/);
        if (mine.some((c) => next.indexOf(c) >= 0)) kids[i].style.marginBottom = '0';
      }
    });
  } catch (e) { /* без правки текст тоже виден */ }
}

/* Помечаем абзацы, которые в Word «не отрываются от следующего»: в разбивке
   на листы они не остаются одни в низу листа, а уезжают вместе со следующим. */
function keepNextMarks(root) {
  if (!docxKeep.length) return;
  try {
    Array.prototype.slice.call(root.querySelectorAll('section.docx > article > *')).forEach((el) => {
      const hit = String(el.className).split(/\s+/)
        .some((c) => /^docx_[a-z0-9]+$/.test(c) && docxKeep.indexOf(c.slice(5)) >= 0);
      if (hit) el.setAttribute('data-keep', '1');
    });
  } catch (e) { /* без пометок тоже видно */ }
}

/* Помечаем таблицы, у которых заголовок повторяется при переносе. */
/* Внутренние поля ячеек: в Word по краям 0,19 см, но таблица может задать
   свои. Из-за этих полей текст в тесной клетке переносится на строку ниже,
   и ряд становится выше — без них таблица выходит ниже эталона. */
function tblPad(dtext, styles) {
  const st = {};
  const re = /<w:style [^>]*w:type="table"[^>]*>[\s\S]*?<\/w:style>/g;
  let m;
  while ((m = re.exec(styles))) {
    const sid = /w:styleId="([^"]+)"/.exec(m[0]);
    const cm = /<w:tblCellMar>([\s\S]*?)<\/w:tblCellMar>/.exec(m[0]);
    if (sid && cm) st[sid[1]] = mar4(cm[1]);
  }
  const ids = Object.keys(st);
  const def = (ids.length && st[ids[0]]) || [0, 7.2, 0, 7.2];
  const out = [];
  const tre = /<w:tbl\b/g;
  while ((m = tre.exec(dtext))) {
    const seg = dtext.slice(m.index, m.index + 3000);
    const pr = /<w:tblPr>([\s\S]*?)<\/w:tblPr>/.exec(seg);
    const body = pr ? pr[1] : '';
    const cm = /<w:tblCellMar>([\s\S]*?)<\/w:tblCellMar>/.exec(body);
    if (cm) { out.push(mar4(cm[1])); continue; }
    const sid = /<w:tblStyle w:val="([^"]+)"/.exec(body);
    out.push((sid && st[sid[1]]) ? st[sid[1]] : def);
  }
  return out;
}
function mar4(x) {
  const g = (k) => {
    const r = new RegExp('<w:' + k + ' w:w="(-?\\d+)"').exec(x);
    return r ? Math.round(parseInt(r[1], 10) / 15 * 100) / 100 : 0;
  };
  return [g('top'), g('left'), g('bottom'), g('right')];
}

/* Word берёт интервал абзацев внутри таблицы из стиля самой таблицы: у
   «Сетки таблицы» он одинарный и без отбивки, тогда как общий по документу —
   1,15 с отбивкой. Из-за этого ряды у нас выходили на ~4 точки выше эталона,
   и на первый лист влезало меньше строк длинной таблицы. */
function tblSpace(dtext, styles) {
  const st = {};
  const re = /<w:style [^>]*w:type="table"[^>]*>[\s\S]*?<\/w:style>/g;
  let m;
  while ((m = re.exec(styles))) {
    const sid = /w:styleId="([^"]+)"/.exec(m[0]);
    if (!sid) continue;
    const ppr = /<w:pPr>([\s\S]*?)<\/w:pPr>/.exec(m[0]);
    if (!ppr) continue;
    const sp = /<w:spacing\b([^>]*)\/?>/.exec(ppr[1]);
    if (!sp) continue;
    const ln = /w:line="(\d+)"/.exec(sp[1]);
    const af = /w:after="(\d+)"/.exec(sp[1]);
    st[sid[1]] = [
      ln ? Math.round((parseInt(ln[1], 10) / 240) * 100) / 100 : 0,
      af ? Math.round((parseInt(af[1], 10) / 15) * 100) / 100 : -1
    ];
  }
  const out = [];
  const tre = /<w:tbl\b/g;
  while ((m = tre.exec(dtext))) {
    const seg = dtext.slice(m.index, m.index + 3000);
    const pr = /<w:tblPr>([\s\S]*?)<\/w:tblPr>/.exec(seg);
    const sid = pr ? /<w:tblStyle w:val="([^"]+)"/.exec(pr[1]) : null;
    out.push(sid && st[sid[1]] ? st[sid[1]] : null);
  }
  return out;
}

/* Высоту строки считаем по самому крупному куску текста в клетке: знак
   абзаца в файле мельче текста и на высоту строки не влияет. */
function tableLines(root) {
  if (!docxTblSpace.length) return;
  try {
    const tabs = root.querySelectorAll('table');
    for (let i = 0; i < tabs.length && i < docxTblSpace.length; i++) {
      const plan = docxTblSpace[i];
      if (!plan) continue;
      const line = plan[0];
      const after = plan[1];
      Array.prototype.slice.call(tabs[i].querySelectorAll('td,th')).forEach((cell) => {
        Array.prototype.slice.call(cell.querySelectorAll('p')).forEach((el) => {
          let size = 0;
          Array.prototype.slice.call(el.querySelectorAll('span')).forEach((s) => {
            if (!(s.textContent || '').trim()) return;
            const f = parseFloat(getComputedStyle(s).fontSize) || 0;
            if (f > size) size = f;
          });
          if (!size) size = parseFloat(getComputedStyle(el).fontSize) || 0;
          let lh = '';
          if (line > 0 && size > 0) {
            const nat = naturalPx(getComputedStyle(el).fontFamily, size);
            /* линии сетки в Word рисуются по границе строки и её не поднимают,
               а окно прибавляет к строке по половине толщины линии сверху и
               снизу — вычитаем этот пиксель, иначе ряд выходит выше эталона */
            if (nat) lh = Math.max(4, Math.round((nat * line - 1) * 100) / 100) + 'px';
          }
          if (lh) {
            el.style.lineHeight = lh;
            /* знак абзаца в файле набран общим размером документа: если его не
               тронуть, строка выйдет выше самого текста */
            if (size > 0) el.style.fontSize = size + 'px';
            /* пустой знак абзаца в клетке бывает набран крупнее текста — в Word
               высоту строки он не поднимает */
            Array.prototype.slice.call(el.querySelectorAll('span')).forEach((s) => {
              s.style.lineHeight = lh;
              if (!(s.textContent || '').trim()) s.style.fontSize = size + 'px';
            });
          }
          if (after >= 0) el.style.marginBottom = after + 'px';
        });
      });
    }
  } catch (e) { /* без правки строки просто выше */ }
}

function cellPads(root) {
  if (!docxTblPad.length) return;
  try {
    const tabs = root.querySelectorAll('table');
    for (let i = 0; i < tabs.length && i < docxTblPad.length; i++) {
      const p = docxTblPad[i];
      if (!p[0] && !p[1] && !p[2] && !p[3]) continue;
      Array.prototype.slice.call(tabs[i].querySelectorAll('td,th')).forEach((c) => {
        c.style.paddingTop = p[0] + 'px';
        c.style.paddingBottom = p[2] + 'px';
        c.style.paddingLeft = p[1] + 'px';
        c.style.paddingRight = p[3] + 'px';
      });
    }
  } catch (e) { /* без внутренних полей — только теснее */ }
}

/* Ширины столбцов таблицы. Когда ширина таблицы в файле не задана жёстко,
   Word сам подгоняет столбцы по содержимому: каждому — по самой длинной его
   строке, и слова не рвутся. Окно же сжимает столбцы до ширины полосы набора
   и переносит слова там, где в Word они стоят в строку. Считаем нужную ширину
   каждого столбца и раздаём место так же, как Word.

   Показ на сайте собирается в стороне и показывается не сразу: пока у листа
   нет размеров, всё измеренное равно нулю. Такие листы запоминаем и повторяем
   подгонку, когда они уже стоят на месте. */
const twWait = [];
let twTimer = 0, twObs = null;
const twRoots = [];
function twSeen(root) {
  if (!root) return;
  for (let i = 0; i < twRoots.length; i++) if (twRoots[i] === root) return;
  twRoots.push(root);
  if (twRoots.length > 8) twRoots.shift();
}
function twRefitAll() {
  for (let i = twRoots.length - 1; i >= 0; i--) {
    const r = twRoots[i];
    if (!r || !r.isConnected) { twRoots.splice(i, 1); continue; }
    try { tableWidths(r); } catch (e) {}
  }
}

/* Ширина полосы набора: лист без внутренних полей. */
function pageTextWidth(el, root) {
  let p = el;
  try {
    while (p && p !== root) {
      if (p.clientWidth > 0 && /docx-frame|docx-pg-flow|docx-page/.test(p.className || '')) break;
      p = p.parentElement;
    }
    if (!p || p === root) return 0;
    const cs = getComputedStyle(p);
    return p.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  } catch (e) { return 0; }
}

/* Запасной счёт нужной ширины — по шрифту, без опоры на разметку. */
function twNeedByFont(t) {
  const need = [];
  try {
    const meas = document.createElement('canvas').getContext('2d');
    Array.prototype.slice.call(t.querySelectorAll('tr')).forEach((tr) => {
      Array.prototype.slice.call(tr.children).forEach((cell, ci) => {
        const blocks = Array.prototype.slice.call(cell.querySelectorAll('p, div'));
        const list = blocks.length ? blocks : [cell];
        let w = 0;
        list.forEach((b) => {
          try {
            const bs = getComputedStyle(b);
            meas.font = (bs.fontStyle || 'normal') + ' ' + (bs.fontWeight || '400') + ' '
              + bs.fontSize + ' ' + bs.fontFamily;
            /* Небольшой запас: холст мерит чуть у́же, чем строка в разметке. */
            w = Math.max(w, meas.measureText(b.textContent || '').width * 1.05
              + (parseFloat(bs.textIndent) || 0));
          } catch (e) { /* пропускаем абзац */ }
        });
        try {
          const ccs = getComputedStyle(cell);
          w += (parseFloat(ccs.paddingLeft) || 0) + (parseFloat(ccs.paddingRight) || 0);
        } catch (e) { /* без отступов */ }
        if (!need[ci] || w > need[ci]) need[ci] = w;
      });
    });
  } catch (e) { return null; }
  return need;
}

/* Подгонка одной таблицы. Все меры приводим к «своим» пикселям макета:
   на экране лист может стоять уменьшенным, и тогда ширина, снятая с разметки,
   не совпадает с той, что пишем в стиль. */
function twFitTable(t, root) {
  if (!t || t.getAttribute('data-tw')) return true;
  const st = (t.style && t.style.width) || '';
  if (st && st !== 'auto' && !/^100\s*%/.test(st)) return true;
  const cols = Array.prototype.slice.call(t.querySelectorAll('colgroup > col'));
  if (!cols.length || cols.length > 64) return true;
  const cellsN = t.querySelectorAll('td,th').length;
  if (!cellsN || cellsN > 600) return true;
  const tRect = t.getBoundingClientRect();
  let tCss = 0;
  try { tCss = parseFloat(getComputedStyle(t).width) || 0; } catch (e) { tCss = 0; }
  const scale = (tRect.width > 1 && tCss > 1) ? tRect.width / tCss : 1;
  /* Пока раскладка и шрифт не готовы, любые меры случайны — просто повторим позже. */
  let sure = tRect.width > 1;
  try { if (document.fonts && document.fonts.status !== 'loaded') sure = false; } catch (e) { sure = false; }
  let want = null;
  try {
    const wrap = document.createElement('div');
    wrap.setAttribute('style', 'position:absolute;visibility:hidden;left:-20000px;top:0;width:max-content;');
    const cl = t.cloneNode(true);
    cl.style.tableLayout = 'auto';
    cl.style.width = 'max-content';
    Array.prototype.slice.call(cl.querySelectorAll('colgroup > col, td, th')).forEach((c) => {
      c.style.width = 'auto'; c.style.whiteSpace = 'nowrap';
    });
    wrap.appendChild(cl);
    (t.getRootNode() || document).appendChild(wrap);
    const cRect = cl.getBoundingClientRect().width;
    let cCss = 0;
    try { cCss = parseFloat(getComputedStyle(cl).width) || 0; } catch (e) { cCss = 0; }
    const cScale = (cRect > 1 && cCss > 1) ? cRect / cCss : 1;
    if (!(cRect > 1)) sure = false;
    want = Array.prototype.slice.call(cl.querySelectorAll('colgroup > col'))
      .map((c) => c.getBoundingClientRect().width / cScale);
    wrap.remove();
  } catch (e) { want = null; sure = false; }
  if (!want || want.length !== cols.length || want.some((w) => !(w > 0))) {
    want = twNeedByFont(t);
    if (document.fonts) sure = false;   /* мерили по шрифту — перепроверим после загрузки */
  }
  if (!want || want.length !== cols.length || want.some((w) => !(w > 0))) return false;
  if (!sure) return false;
  const curCols = cols.map((c) => c.getBoundingClientRect().width / scale);
  if (!want.some((w, i) => curCols[i] < w - 0.5)) return true;   /* места и так хватает */
  const sum = want.reduce((a, b) => a + b, 0);
  const room = Math.max(tRect.width / scale, 0);            /* сколько места уже отведено */
  const limit = pageTextWidth(t, root);                      /* ширина текста страницы */
  let target = 0;
  if (sum <= room + 1) target = room;
  else if (limit > 8 && sum <= limit + 1) target = sum;
  else return false;                                         /* места мало — проверим позже */
  if (!(target > 8)) return false;
  const k = target / sum;
  const finals = want.map((w) => Math.max(Math.ceil(w), Math.round(w * k)));
  t.style.tableLayout = 'fixed';
  t.style.width = Math.round(finals.reduce((a, b) => a + b, 0) + 1) + 'px';
  cols.forEach((c, i) => { c.style.width = finals[i] + 'px'; });
  t.setAttribute('data-tw', '1');
  return true;
}

function twQueue(root) {
  if (!root) return;
  for (let i = 0; i < twWait.length; i++) if (twWait[i].root === root) return;
  twWait.push({ root: root, tries: 0 });
  if (!twTimer) twTimer = setTimeout(twRunWait, 150);
  /* Как только у листа появятся размеры (его показали) — подгоняем сразу. */
  try {
    if (typeof ResizeObserver !== 'undefined') {
      if (!twObs) twObs = new ResizeObserver(() => { if (!twTimer) twRunWait(); });
      twObs.observe(root);
    }
  } catch (e) { /* без наблюдателя сработают повторы по таймеру */ }
}

function twRunWait() {
  twTimer = 0;
  const list = twWait.splice(0, twWait.length);
  const again = [];
  list.forEach((item) => {
    let ready = false;
    try { ready = tableWidths(item.root) === true; } catch (e) { ready = false; }
    if (!ready && item.tries < 60) { item.tries++; again.push(item); }
  });
  if (again.length) {
    twWait.push.apply(twWait, again);
    twTimer = setTimeout(twRunWait, 400);
  }
}

function tableWidths(root) {
  try {
    /* Лист ещё без размеров (показ готовится в стороне) — отложим подгонку. */
    if (!(root.getBoundingClientRect().width > 1) || !(root.clientWidth > 1)) {
      twQueue(root);
      return false;
    }
    let need = false;
    Array.prototype.slice.call(root.querySelectorAll('table')).forEach((t) => {
      let r = true;
      try { r = twFitTable(t, root); } catch (e) { r = false; }
      if (r === false) need = true;
    });
    twSeen(root);
    if (need) { twQueue(root); return false; }
    return true;
  } catch (e) { return true; }
}
try {
  if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => { twRefitAll(); if (twWait.length && !twTimer) twRunWait(); });
  }
} catch (e) { /* шрифты подтянутся и без этого */ }

/* Повторная подгонка столбцов, когда листы уже показаны. Зовётся из показа
   документа: сборка страниц идёт в стороне, и первый заход может остаться
   без размеров. */
export function refitDocxTables(host) {
  const go = () => {
    try {
      const sh = host && host.shadowRoot;
      const body = sh ? (sh.querySelector('.docx-body') || sh) : null;
      if (body) tableWidths(body);
    } catch (e) { /* подгонка не обязательна */ }
  };
  go();
  try { if (typeof requestAnimationFrame === 'function') requestAnimationFrame(go); } catch (e) {}
  [300, 900, 2000, 4000, 7000, 11000].forEach((d) => setTimeout(go, d));
}

/* Word не добавляет отбивку «после абзаца» у последнего абзаца в клетке:
   иначе каждая клетка выходит выше, чем в оригинале, и таблица ползёт вниз. */
function cellTail(root) {
  try {
    Array.prototype.slice.call(root.querySelectorAll('td,th')).forEach((c) => {
      let last = null;
      for (let k = c.lastElementChild; k; k = k.previousElementSibling) {
        if (k.tagName === 'P' || k.tagName === 'DIV') { last = k; break; }
      }
      if (last && !last.querySelector('table')) last.style.marginBottom = '0px';
    });
  } catch (e) { /* без этой правки таблица просто выше */ }
}

/* Word считает высоту строки с картинкой в клетке таблицы как высоту самой
   картинки плюс высоту текстовой строки абзаца. Без этого ряд с картинкой
   выходит ниже оригинала на ~13 точек и таблица уезжает вверх. */
function imageLines(root) {
  try {
    Array.prototype.slice.call(root.querySelectorAll('td,th')).forEach((c) => {
      Array.prototype.slice.call(c.querySelectorAll('p')).forEach((p) => {
        const img = p.querySelector('img');
        if (!img || img.closest('p') !== p) return;
        const h = img.offsetHeight || img.getBoundingClientRect().height;
        if (!h) return;
        const lh = parseFloat(getComputedStyle(p).lineHeight) || 0;
        /* Высота строки с рисунком = высота рисунка плюс вынос буквы — так
           и в Word. Если абзац просит интервал больше самого рисунка, строка
           раздувается пустым местом под базовой линией; тогда ставим обычный. */
        if (lh > h) p.style.lineHeight = 'normal';
      });
    });
  } catch (e) { /* без этого ряд с картинкой просто ниже */ }
}

function tableHeads(root) {
  if (!docxTblHead.length) return;
  try {
    const tabs = root.querySelectorAll('table');
    for (let i = 0; i < tabs.length && i < docxTblHead.length; i++) {
      if (docxTblHead[i]) tabs[i].setAttribute('data-thead', '1');
    }
  } catch (e) { /* без пометок тоже видно */ }
}

/* Показываем рамку листа, если она задана в самом файле. */
function framePage(h) {
  let css = '';
  /* Рамку ставим только тому разделу, у которого она в файле: у одного
     документа разделы бывают и с рамкой, и без неё (альбомный лист с ней,
     обычные — без). Разбор идёт по разделам, а не на весь документ. */
  let secs = [];
  try { secs = Array.prototype.slice.call(h.box ? h.box.querySelectorAll('section.docx') : []); } catch (e) { secs = []; }
  /* Пустой лист-вставка (перенос знака разрыва колонки) — не отдельный
     раздел: из счёта рамок его исключаем, иначе рамка сползает на все листы. */
  secs = secs.filter((s) => !s.classList.contains('docx-blank'));
  const frames = docxSectFrames;
  const perSection = frames.some((f) => f) && secs.length === frames.length;
  if (perSection) {
    css += 'section.docx{position:relative}';
    secs.forEach((s, i) => {
      if (!frames[i]) return;
      const cls = 'docx-frame-' + i;
      try { s.classList.add(cls); } catch (e) { /* класс уже есть — не беда */ }
      css += frames[i].replace(/section\.docx::after/g, '.' + cls + '::after');
    });
  } else if (docxFrame) {
    css += 'section.docx{position:relative}' + docxFrame;
  }
  /* Общий размер буквы берём из файла: от него считается высота строки. */
  if (docxBasePt) css += 'section.docx{font-size:' + docxBasePt + 'pt}';
  if (!css) return;
  try {
    const st = document.createElement('style');
    st.textContent = css;
    h.sh.appendChild(st);
  } catch (e) { /* нет рамки — не беда */ }
}

/* Word заполняет колонки сверху вниз до низа листа и держит их такой
   высоты всё время; окно же по умолчанию уравнивает колонки по высоте и
   разносит по ним текст поровну. Из-за этого заголовки и таблицы после
   колонки оказывались не в той колонке. Задаём колонкам высоту полосы
   набора и наполнение сверху вниз — тогда текст ложится как в Word. */
function columnBreaks(box) {
  try {
    const arts = box.querySelectorAll('section.docx > article');
    Array.prototype.forEach.call(arts, (art) => {
      const cols = parseInt(getComputedStyle(art).columnCount, 10) || 1;
      if (cols <= 1) return;
      const kids = Array.prototype.slice.call(art.children);
      let lastBrk = -1;
      kids.forEach((p, i) => {
        if (!p.textContent || p.textContent.indexOf(COLBRK) < 0) return;
        lastBrk = i;
        Array.prototype.slice.call(p.querySelectorAll('span')).forEach((s) => {
          if (s.textContent.indexOf(COLBRK) >= 0) s.textContent = s.textContent.replace(COLBRK, '');
        });
        const next = kids[i + 1];
        if (next) next.style.breakBefore = 'column';
      });
      const sec = art.parentNode;
      const scs = sec ? getComputedStyle(sec) : null;
      if (!scs) return;
      const hPage = (parseFloat(scs.minHeight) || sec.offsetHeight || 0)
        - (parseFloat(scs.paddingTop) || 0) - (parseFloat(scs.paddingBottom) || 0);
      if (hPage > 200) { art.style.columnFill = 'auto'; art.style.height = Math.round(hPage) + 'px'; }
      /* Если раздел кончается разрывом колонки (после него только пустые
         абзацы), в Word знак переводит набор в следующую колонку, а её уже
         нет — открывается новый лист того же раздела. Он выходит пустым, но
         Word/PDF его печатает — повторяем, иначе разъезжается нумерация
         листов (альбомный лист оказывается на месте предпоследнего). */
      if (lastBrk >= 0) {
        const tail = kids.slice(lastBrk + 1).every((p) => !(p.textContent || '').trim());
        if (tail && sec && sec.parentNode) {
          const blank = sec.cloneNode(false);
          blank.classList.add('docx-blank');
          const ba = art.cloneNode(false);
          blank.appendChild(ba);
          sec.parentNode.insertBefore(blank, sec.nextSibling);
        }
      }
    });
  } catch (e) { /* без правки текст в колонках только уравнивается */ }
}

/* Точечный заполнитель оглавления. Сборщик рисует позицию табуляции
   простым пробелом и точки до номера страницы не ставит. Находим метку
   (её поставили на место табуляции при разборе файла) и заменяем обычным
   заполнителем: отрезок с точечной линией внизу, растянутый до номера. */
/* Знаки табуляции: Word ставит текст на позиции, заданные в абзаце — по левому
   краю, по центру, по правому краю и по разряду (по запятой в числе); дальше
   последней позиции счёт идёт шагом табуляции. Сборщик знак попросту
   выбрасывает, и столбцы схлопываются в узкий пробел — поэтому считаем позиции
   сами: меряем, сколько занимает текст за знаком, и растягиваем промежуток до
   нужной позиции точно так же, как это делает Word. */
function tabStops(box) {
  try {
    const stepPx = Math.max(12, (docxTabStep || 720) / 15);
    const widthOf = (frag, p) => {
      const w = document.createElement('span');
      w.style.cssText = 'position:absolute;left:-99999px;top:0;white-space:nowrap;visibility:hidden';
      w.appendChild(frag);
      p.appendChild(w);
      const r = w.getBoundingClientRect().width;
      if (w.parentNode) w.parentNode.removeChild(w);
      return r;
    };
    Array.prototype.forEach.call(box.querySelectorAll('p'), (p) => {
      if (!p.textContent || p.textContent.indexOf(TBMARK) < 0) return;
      /* 1. Метки превращаем в пустые распорки — это места знаков табуляции. */
      const holders = [], texts = [];
      const walk = document.createTreeWalker(p, NodeFilter.SHOW_TEXT, null);
      let t;
      while ((t = walk.nextNode())) texts.push(t);
      texts.forEach((node) => {
        let guard = 0, cur = node;
        while (cur && cur.nodeValue && cur.nodeValue.indexOf(TBMARK) >= 0 && guard++ < 200) {
          const v = cur.nodeValue, k = v.indexOf(TBMARK);
          const mm = /^\u00a7TB([0-9lcrbdnhmuw,;]*)\u00a7/.exec(v.slice(k));
          const par = cur.parentNode;
          if (!mm || !par) break;
          const holder = document.createElement('span');
          holder.style.cssText = 'display:inline-block;width:0;overflow:hidden;vertical-align:baseline';
          const after = document.createTextNode(v.slice(k + mm[0].length));
          if (k > 0) {
            cur.nodeValue = v.slice(0, k);
            par.insertBefore(holder, cur.nextSibling);
          } else {
            par.insertBefore(holder, cur);
            cur.nodeValue = '';
          }
          par.insertBefore(after, holder.nextSibling);
          holder.__stops = mm[1];
          holders.push(holder);
          cur = after;
        }
      });
      if (!holders.length) return;
      /* 2. Позиции из файла (в твипах) плюс шаг по умолчанию за последней. */
      const stops = [];
      String(holders[0].__stops || '').split(';').forEach((s) => {
        const a = s.split(',');
        const pos = parseFloat(a[0]);
        if (!isFinite(pos) || pos <= 0) return;
        stops.push({ pos: pos / 15, val: a[1] || 'l', lead: a[2] || 'n' });
      });
      stops.sort((a, b) => a.pos - b.pos);
      const limit = p.getBoundingClientRect().width + stepPx * 4;
      const from = stops.length ? stops[stops.length - 1].pos : 0;
      for (let x = from + stepPx; x < limit; x += stepPx) stops.push({ pos: x, val: 'l', lead: 'n' });
      /* 3. Каждый знак: меряем текст за ним и ставим его на нужную позицию.
         Счёт позиций идёт от начала текста абзаца, поэтому сначала берём
         ширину того, что стоит до первого знака. */
      let caret = 0;
      try {
        if (p.firstChild) {
          const rg0 = document.createRange();
          rg0.setStartBefore(p.firstChild);
          rg0.setEndBefore(holders[0]);
          caret = widthOf(rg0.cloneContents(), p);
        }
      } catch (e) { caret = 0; }
      const drawLead = (el, kind, w) => {
        if (w < 2) return;
        if (kind === 'd' || kind === 'm') {
          el.style.backgroundImage = 'linear-gradient(to right, currentColor 0 2px, transparent 2px 5px)';
          el.style.backgroundRepeat = 'repeat-x';
          el.style.backgroundSize = '5px 2px';
        } else if (kind === 'h') {
          el.style.backgroundImage = 'linear-gradient(to right, currentColor 0 4px, transparent 4px 8px)';
          el.style.backgroundRepeat = 'repeat-x';
          el.style.backgroundSize = '8px 1px';
        } else if (kind === 'u' || kind === 'w') {
          el.style.backgroundImage = 'linear-gradient(to right, currentColor, currentColor)';
          el.style.backgroundRepeat = 'no-repeat';
          el.style.backgroundSize = '100% ' + (kind === 'w' ? 2 : 1) + 'px';
        } else return;
        el.style.backgroundPosition = '0 100%';
      };
      holders.forEach((h, i) => {
        const next = holders[i + 1] || null;
        const rg = document.createRange();
        try {
          rg.setStartAfter(h);
          if (next) rg.setEndBefore(next);
          else if (p.lastChild) rg.setEndAfter(p.lastChild);
          else return;
        } catch (e) { return; }
        let w = 0;
        try { w = widthOf(rg.cloneContents(), p); } catch (e) { w = 0; }
        /* Вид «по разряду»: число садится на позицию своей запятой. */
        let wb = w;
        if (w > 0) {
          try {
            const tw = document.createTreeWalker(p, NodeFilter.SHOW_TEXT, null);
            let n2, cut = null;
            while ((n2 = tw.nextNode())) {
              if (!rg.intersectsNode(n2)) continue;
              const v2 = n2.nodeValue || '';
              for (let k2 = 0; k2 < v2.length; k2++) {
                if (v2[k2] === ',' || v2[k2] === '.' || v2[k2] === '\u066b') { cut = { n: n2, o: k2 }; break; }
              }
              if (cut) break;
            }
            if (cut) {
              const r2 = rg.cloneRange(); r2.setEnd(cut.n, cut.o);
              wb = widthOf(r2.cloneContents(), p);
            }
          } catch (e) { wb = w; }
        }
        const startAt = (st) => st.val === 'c' ? st.pos - w / 2
          : st.val === 'r' ? st.pos - w
          : st.val === 'd' ? st.pos - wb : st.pos;
        let ch = null, x = caret;
        for (let si = 0; si < stops.length; si++) {
          if (stops[si].pos <= caret + 0.5) continue;
          ch = stops[si]; x = startAt(ch); break;
        }
        if (ch && x < caret) {
          for (let sj = stops.indexOf(ch) + 1; sj < stops.length; sj++) {
            const xx = startAt(stops[sj]);
            if (xx >= caret) { ch = stops[sj]; x = xx; break; }
          }
        }
        if (!ch) { ch = { lead: 'n' }; x = caret + stepPx; }
        if (x < caret) x = caret;
        h.style.width = Math.round(x - caret) + 'px';
        drawLead(h, ch.lead, x - caret);
        caret = x + w;
      });
    });
  } catch (e) { /* без табуляции текст идёт подряд — как раньше */ }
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
/* Word держит рядом со стилем абзаца парный стиль знака (связка w:link).
   Сборщик склеивает их и берёт свойства из парного — заголовки выходят
   чужим размером и цветом. Word при выводе так не делает: берётся сам стиль
   абзаца. Снимаем связку в разобранном файле, сам файл не трогаем. */
let docxBasePt = 0; /* общий размер буквы документа, если он задан в файле */
let docxNoteIds = []; /* номера сносок из файла в порядке их знаков в тексте */
let docxCommentMeta = {}; /* примечания: номер по порядку и подпись автора для знака [Р1] */
let docxHyphen = false; /* разрешены ли в файле переносы слов */
let docxCtx = [];  /* стили, между соседними абзацами которых отбивки нет */
let docxKeep = []; /* стили, которые не отрываются от следующего абзаца */
let docxTblHead = []; /* у каких таблиц файл просит повторять строку заголовка */
let docxTblPad = []; /* внутренние поля ячеек каждой таблицы, в точках */
let docxTblSpace = []; /* интервал абзацев из стиля таблицы: [множитель, отбивка] */
let docxSectFrames = []; /* рамка листа по каждому разделу: у разных разделов она своя */
let docxLineNums = []; /* нумерация строк по разделам: у каждой части файла своя */
let docxSectSizes = []; /* размеры листов по разделам — по ним сличаем листы сборщика */
let docxLineNum = null; /* нумерация строк включена, если файл её задал */
let docxFirstHead = false; /* первая страница идёт без шапки */
let docxFirstFoot = false; /* первая страница идёт без подвала */
let docxHeadNum = false;   /* в шапке файла стоит поле номера страницы */
const COLBRK = '\u00a7CBR\u00a7'; /* метка разрыва колонки (колонки Word) */
/* Метка знака табуляции: в ней едет список позиций из абзаца — «позиция, вид
   выравнивания, заполнитель» через запятую, позиции через точку с запятой. */
const TBMARK = '\u00a7TB';
/* Метка примечания рецензента: сборщик сам примечания не подсвечивает и знак
   не ставит, поэтому отмечаем в тексте начало и конец выделенного куска
   и по этим меткам рисуем ту же розовую подложку и знак [Р1], что в Word. */
const CMMARK = '\u00a7CM';
/* Виды позиций и заполнители в файле пишут словами — переводим в короткие знаки. */
const TABVAL = { left: 'l', start: 'l', num: 'l', center: 'c', right: 'r', end: 'r', decimal: 'd', bar: 'b' };
const TABLEAD = { none: 'n', dot: 'd', hyphen: 'h', underscore: 'u', middleDot: 'm', heavy: 'w' };
let docxTabStep = 720; /* шаг табуляции по умолчанию (в твипах), если в файле не задан */

/* Рамка листа: в файле она описана у раздела страницы. Сборщик её не рисует,
   а в Word рамка есть — берём её из файла и повторяем один в один. */
let docxFrame = '';
const FRAME_LINE = { single: 'solid', double: 'double', dashed: 'dashed', dotted: 'dotted', dotDash: 'dashed', dotDotDash: 'dashed', thick: 'solid', wave: 'solid', triple: 'double' };

/* Рамки всех разделов файла по порядку: пустая строка там, где рамки нет. */
function framesFromXml(xml) {
  const out = [];
  const re = /<w:sectPr\b[^>]*>[\s\S]*?<\/w:sectPr>/g;
  let m;
  while ((m = re.exec(xml))) out.push(frameFromXml(m[0]));
  return out;
}

function frameFromXml(xml) {
  const m = /<w:pgBorders\b([^>]*)>([\s\S]*?)<\/w:pgBorders>/.exec(xml);
  if (!m) return '';
  const fromPage = /w:offsetFrom="page"/.test(m[1]);
  const mar = /<w:pgMar\b([^>]*)\/>/.exec(xml);
  const tw = (k) => {
    const r = mar && new RegExp('w:' + k + '="(\\d+)"').exec(mar[1]);
    return r ? parseInt(r[1], 10) / 15 : 0;
  };
  const sides = { top: 'top', right: 'right', bottom: 'bottom', left: 'left' };
  let any = false;
  const parts = [];
  const gaps = {};
  Object.keys(sides).forEach((s) => {
    const sm = new RegExp('<w:' + s + '\\b([^/]*)\\/>').exec(m[2]);
    if (!sm) return;
    const val = (/w:val="([^"]+)"/.exec(sm[1]) || [, 'single'])[1];
    if (val === 'none' || val === 'nil') return;
    const sz = parseInt((/w:sz="(\d+)"/.exec(sm[1]) || [, '8'])[1], 10);
    const sp = parseInt((/w:space="(\d+)"/.exec(sm[1]) || [, '0'])[1], 10);
    const col = (/w:color="([0-9A-Fa-f]{6})"/.exec(sm[1]) || [, '000000'])[1];
    const w = Math.max(1, Math.round((sz / 8) * 4 / 3));
    gaps[s] = Math.round(sp * 4 / 3) + (fromPage ? 0 : Math.round(tw(s)));
    parts.push('border-' + s + ':' + w + 'px ' + (FRAME_LINE[val] || 'solid') + ' #' + col + ';');
    any = true;
  });
  if (!any) return '';
  return 'section.docx::after{content:"";position:absolute;pointer-events:none;' +
    'top:' + gaps.top + 'px;right:' + gaps.right + 'px;bottom:' + gaps.bottom + 'px;left:' + gaps.left + 'px;' +
    parts.join('') + '}';
}

async function unlinkStyles(bytes) {
  docxFrame = '';
  docxSectFrames = [];
  docxLineNums = [];
  docxSectSizes = [];
  docxLineNum = null;
  docxFirstHead = false;
  docxFirstFoot = false;
  docxHeadNum = false;
  docxBasePt = 0;
  docxCtx = [];
  docxKeep = [];
  docxTblHead = [];
  docxTblPad = [];
  docxTblSpace = [];
  docxNoteIds = [];
  docxCommentMeta = {};
  docxHyphen = false;
  let colBrkXml = null; /* разобранный файл с метками разрывов колонок */
  try {
    const zip = await JSZip.loadAsync(bytes);
    const setf = zip.file('word/settings.xml');
    if (setf) {
      const sx = await setf.async('string');
      /* Шаг табуляции по умолчанию: он нужен там, где знак стоит за последней
         заданной позицией — Word ведёт счёт дальше этим шагом. */
      const ds = /<w:defaultTabStop\b[^>]*w:val="(-?\d+)"/.exec(sx);
      if (ds) docxTabStep = parseInt(ds[1], 10) || 720;
      /* Переносы буквы в файле включаются отдельно; без такой пометки Word
         слова не переносит — а сборщик переносит всегда. */
      const m = /<w:autoHyphenation\b([^>]*)\/>/.exec(sx);
      docxHyphen = !!m && !/w:val="(0|false|off)"/.test(m[1]);
    }
    /* Список примечаний рецензента: из него берём подпись автора — по ней
       строится знак [Р1] рядом с выделенным куском, как это делает Word. */
    let cxml = '';
    try { const cf = zip.file('word/comments.xml'); if (cf) cxml = await cf.async('string'); } catch (e) { cxml = ''; }
    const doc = zip.file('word/document.xml');
    if (doc) {
      try {
        const dtext = await doc.async('string');
        docxSectFrames = framesFromXml(dtext);
        /* Нумерация строк задаётся у раздела (lnNumType). В файле она может
           стоять у одного раздела, но идёт сплошным счётом по всему документу. */
        /* У раздела может быть задан особый колонтитул первой страницы
           (w:titlePg). Если своего колонтитула для первой страницы в файле
           нет, первая страница идёт вовсе без него — так печатает Word.
           Сборщик в этом случае подставляет туда обычный, поэтому помечаем. */
        const sects = dtext.match(/<w:sectPr\b[\s\S]*?<\/w:sectPr>/g) || [];
        docxFirstHead = sects.some((s) => /<w:titlePg\b/.test(s) && !/<w:headerReference\b[^>]*w:type="first"/.test(s));
        docxFirstFoot = sects.some((s) => /<w:titlePg\b/.test(s) && !/<w:footerReference\b[^>]*w:type="first"/.test(s));
        /* Нумерация строк — свойство раздела, а не всего документа: она может
           быть включена у одной части и выключена у остальных. Поэтому читаем
           её по каждому разделу отдельно и помним ещё размеры листов: у
           сборщика листов может выйти больше, чем разделов в файле, и тогда
           сличаем их по размеру. */
        docxLineNums = sects.map((t) => {
          const lnm = /<w:lnNumType\b([^>]*)\/>/.exec(t);
          if (!lnm) return null;
          const num = (k, d) => {
            const r = new RegExp('w:' + k + '="(-?\\d+)"').exec(lnm[1]);
            return r ? parseInt(r[1], 10) : d;
          };
          return {
            countBy: num('countBy', 1) || 1,
            start: num('start', 1) || 1,
            distance: num('distance', 360),
            restart: (/w:restart="([a-zA-Z]+)"/.exec(lnm[1]) || [, 'newPage'])[1]
          };
        });
        docxSectSizes = sects.map((t) => {
          const sz = /<w:pgSz\b([^>]*)\/>/.exec(t);
          if (!sz) return null;
          const w = (/\bw:w="(\d+)"/.exec(sz[1]) || [])[1];
          const h = (/\bw:h="(\d+)"/.exec(sz[1]) || [])[1];
          if (!w || !h) return null;
          /* Твипы — в точки окна: страница шириной 12240 твипов выходит 816 точек. */
          return [parseInt(w, 10) / 15, parseInt(h, 10) / 15];
        });
        docxLineNum = docxLineNums.filter(Boolean)[0] || null;
        docxFrame = docxSectFrames.filter(Boolean)[0] || frameFromXml(dtext);
        docxNoteIds = (dtext.match(/<w:footnoteReference w:id="(-?\d+)"/g) || [])
          .map((s) => (/"(-?\d+)"/.exec(s) || [])[1]);
        /* Какие таблицы помечены «повторять строку заголовка»: их первый ряд
           печатается и на следующем листе, когда таблица разрывается. */
        const starts = [];
        const tre = /<w:tbl\b/g;
        let tm;
        while ((tm = tre.exec(dtext))) starts.push(tm.index);
        docxTblHead = starts.map((pos) => {
          const seg = dtext.slice(pos, pos + 4000);
          const tr = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/.exec(seg);
          return !!(tr && /<w:tblHeader\b/.test(tr[1]));
        });
        try {
          const stf = zip.file('word/styles.xml');
          const stext = stf ? await stf.async('string') : '';
          docxTblPad = tblPad(dtext, stext);
          docxTblSpace = tblSpace(dtext, stext);
        } catch (e2) { docxTblPad = []; }
        /* Разрыв колонки сборщик отбрасывает (в знаке разрыва ему виден только
           перенос строки). Ставим на его место свою метку: по ней потом
           переносим весь следующий абзац в соседнюю колонку, как в Word. */
        let drepl = dtext;
        if (/<w:tabs>/.test(drepl)) {
          drepl = drepl.replace(/<w:p\b[^>]*>[\s\S]*?<\/w:p>/g, (para) => {
            const tb = /<w:tabs\b[^>]*>([\s\S]*?)<\/w:tabs>/.exec(para);
            if (!tb) return para;
            /* Собираем все позиции абзаца: каждый знак табуляции потом сам
               найдёт ближайшую из них справа от себя — как делает Word. */
            const list = [];
            const ri = /<w:tab\b([^>]*)\/>/g;
            let mi;
            while ((mi = ri.exec(tb[1]))) {
              const pos = (/\bw:pos="(-?\d+)"/.exec(mi[1]) || [, '0'])[1];
              const val = (/\bw:val="(\w+)"/.exec(mi[1]) || [, 'left'])[1];
              const ldr = (/\bw:leader="(\w+)"/.exec(mi[1]) || [, 'none'])[1];
              if (val === 'clear') continue;
              list.push(pos + ',' + (TABVAL[val] || 'l') + ',' + (TABLEAD[ldr] || 'n'));
            }
            if (!list.length) return para;
            const mark = TBMARK + list.join(';') + '\u00a7';
            return para.replace(/<w:tab\/>/g, '<w:t xml:space="preserve">' + mark + '</w:t>');
          });
        }
        const dbrk = drepl.replace(/<w:br\b[^>]*w:type="column"[^>]*\/>/g,
          '<w:t xml:space="preserve">' + COLBRK + '</w:t>');
        /* Примечания рецензента: сборщик не подсвечивает кусок, к которому
           оставлено примечание, и не ставит знак — его видно только при
           включённых примечаниях и совсем не так, как в Word. Размечаем
           начало и конец куска своими метками, а по ним потом подсветим
           кусок так же, как Word: розовой подложкой и тонкими полосками. */
        let dcmm = dbrk;
        if (dcmm.indexOf('<w:commentRange') >= 0) {
          const order = [];
          const seen = {};
          const ridge = /<w:commentRange(?:Start|End) w:id="(\d+)"/g;
          let rgi;
          while ((rgi = ridge.exec(dcmm))) {
            if (!seen[rgi[1]]) { seen[rgi[1]] = 1; order.push(rgi[1]); }
          }
          docxCommentMeta = {};
          order.forEach((id, i) => {
            const tag = new RegExp('<w:comment\\b[^>]*w:id="' + id + '"').exec(cxml);
            const ini = tag ? (/\bw:initials="([^"]*)"/.exec(tag[0]) || [])[1] : '';
            docxCommentMeta[id] = { n: i + 1, initials: (ini || '\u0420') };
          });
          dcmm = dcmm.replace(/<w:commentRangeStart w:id="(\d+)"\s*\/>/g, (s, id) =>
              '<w:r><w:t xml:space="preserve">' + CMMARK + 'S' + id + '\u00a7</w:t></w:r>')
            .replace(/<w:commentRangeEnd w:id="(\d+)"\s*\/>/g, (s, id) =>
              '<w:r><w:t xml:space="preserve">' + CMMARK + 'E' + id + '\u00a7</w:t></w:r>')
            /* Само примечание нам не нужно: место знака знаем по концу куска. */
            .replace(/<w:commentReference w:id="\d+"\s*\/>/g, '');
        }
        if (dcmm !== dtext) colBrkXml = dcmm;
      } catch (e) { docxFrame = ''; docxNoteIds = []; }
    }
    const f = zip.file('word/styles.xml');
    const num = zip.file('word/numbering.xml');
    let changed = false;
    /* Есть ли в шапке поле номера страницы: сборщик оставляет на его месте
       пустое место, и номер надо проставить самим — по листу. */
    try {
      const heads = Object.keys(zip.files).filter((n) => /^word\/header\d*\.xml$/.test(n));
      for (let i = 0; i < heads.length; i++) {
        const t = await zip.file(heads[i]).async('string');
        if (/<w:instrText[^>]*>[^<]*PAGE\b/.test(t)) { docxHeadNum = true; break; }
      }
    } catch (e) { /* без этой пометки номер в шапку не поставим */ }
    if (colBrkXml) { zip.file('word/document.xml', colBrkXml); changed = true; }
    if (num) {
      /* Знак маркера списка в файле записан кодом шрифта Symbol — в системе
         такого шрифта нет, и вместо маркера выходит пустой квадрат. Ставим
         обычный знак и обычный шрифт: вид тот же, а пустого квадрата нет. */
      const nx = await num.async('string');
      const fixed = nx.replace(/\uf0b7/g, '\u2022').replace(/"(Symbol|Wingdings|Webdings)"/g, '"Arial"');
      if (fixed !== nx) { zip.file('word/numbering.xml', fixed); changed = true; }
    }
    if (!f) return changed ? await zip.generateAsync({ type: 'arraybuffer' }) : bytes;
    const xml = await f.async('string');
    const dm = /<w:docDefaults>[\s\S]*?<w:sz w:val="(\d+)"/.exec(xml);
    docxBasePt = dm ? parseInt(dm[1], 10) / 2 : 0;
    docxCtx = [];
    docxKeep = [];
    const re = /<w:style [^>]*w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g;
    let sm;
    while ((sm = re.exec(xml))) {
      if (/<w:contextualSpacing\b/.test(sm[2])) docxCtx.push(sm[1].toLowerCase());
      if (/<w:keepNext\b/.test(sm[2])) docxKeep.push(sm[1].toLowerCase());
    }
    const fixed = xml.replace(/<w:link\s+w:val="[^"]*"\s*\/>/g, '');
    if (fixed !== xml) { zip.file('word/styles.xml', fixed); changed = true; }
    return changed ? await zip.generateAsync({ type: 'arraybuffer' }) : bytes;
  } catch (e) { return bytes; }
}

export async function renderDocxBody(bytes, el) {
  const h = docxPageHost(el);
  if (!h) return null;
  const t0 = performance.now();
  try { h.sh.innerHTML = ''; h.box = document.createElement('div'); h.box.className = 'docx-body'; } catch (e) {}
  try {
    bytes = await unlinkStyles(bytes);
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
  /* Первая страница без своего колонтитула — убираем тот, что подставил сборщик:
     иначе на титульной странице появляется чужой колонтитул и номер страницы. */
  if (docxFirstHead || docxFirstFoot) {
    const first = Array.prototype.slice.call(h.box.querySelectorAll('section.docx'))
      .filter((s) => !s.classList.contains('docx-blank'))[0];
    if (first) {
      const drop = (tag) => Array.prototype.slice.call(first.children)
        .filter((k) => k.tagName === tag).forEach((k) => { if (k.parentNode) k.parentNode.removeChild(k); });
      if (docxFirstHead) drop('HEADER');
      if (docxFirstFoot) drop('FOOTER');
    }
  }
  /* Переносы слов: Word делает их, только если они разрешены в файле.
     Иначе строки рвутся по другому месту, чем в оригинале. */
  if (!docxHyphen) {
    h.box.style.hyphens = 'none';
    Array.prototype.forEach.call(h.box.querySelectorAll('p,li'), (el) => { el.style.hyphens = 'none'; });
  }
  /* Формулы Word рисуем «этажеркой» (дробь, корень, пределы, матрица) —
     иначе блок выходит вдвое ниже и лист забирает лишнюю строку. */
  try {
    const eqs = await docxEquations(bytes);
    if (eqs.length) applyEquations(h.box, eqs);
  } catch (e) { /* без формул текст тоже видно */ }
  if (!h.box.parentNode) h.sh.appendChild(h.box);
  columnBreaks(h.box);
  fixSymbolMarks(h.box);
  monoFonts(h.box);
  calmStyles(h);
  tableWidths(h.box);
  docxComments(h.box);
  framePage(h);
  fitLineHeights(h.box);
  tabStops(h.box);
  contextSpacing(h.box);
  keepNextMarks(h.box);
  tableHeads(h.box);
  cellPads(h.box);
  cellTail(h.box);
  imageLines(h.box);
  tableLines(h.box);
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

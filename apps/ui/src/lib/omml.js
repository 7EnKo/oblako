/* Формулы Word.

   Формулу Word хранит не текстом, а набором «этажерки»: дробь — числитель и
   знаменатель, корень — с крышкой, сумма и интеграл — со значками и пределами,
   матрица — рядами. Сборщик страниц формулу не понимает и показывает её плоской
   строкой («a/b = x»), из-за чего блок выходит вдвое ниже, чем в Word.

   Здесь читаем файл Word и переводим формулу в запись, которую окно умеет
   рисовать «этажеркой» (MathML). Тогда высота блока и вид совпадают с Word. */
import JSZip from 'jszip';

const OPS = /^[=+\-−×÷·⋅±∓≤≥<>≈≠≡∞∫∑∏√∛()\[\]{}|,;:!]+$/;

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function kids(node) {
  return Array.prototype.slice.call(node.childNodes).filter((n) => n.nodeType === 1);
}

function first(node, name) {
  if (!node) return null;
  const list = kids(node);
  for (let i = 0; i < list.length; i++) if (list[i].localName === name) return list[i];
  return null;
}

const PR = /Pr$/;

/* Часть формулы (основание степени, числитель дроби, подкоренное выражение)
   Word пишет по-разному: и в обёртке (m:e, m:num), и просто первым ребёнком.
   Без второго случая от «x²» оставалась одна «2», а у дроби исчезал числитель. */
function body(node) {
  return kids(node).filter((k) => !PR.test(k.localName));
}

function lead(node, name, stops) {
  const ex = first(node, name);
  if (ex) return [ex];
  const list = body(node);
  const i = list.findIndex((k) => stops.indexOf(k.localName) >= 0);
  return i < 0 ? list : list.slice(0, i);
}

function tail(node, name) {
  const ex = first(node, name);
  return ex ? [ex] : [];
}

function after(node, names) {
  const list = body(node);
  let i = -1;
  list.forEach((k, j) => { if (names.indexOf(k.localName) >= 0) i = j; });
  return i < 0 ? list : list.slice(i + 1);
}

/* Каждая часть формулы идёт в своей рамке: иначе дробь получает три части
   вместо двух и окно считает её испорченной. */
function rl(list) {
  return '<mrow>' + (list && list.length ? list.map(render).join('') : '') + '</mrow>';
}

function textOf(node) {
  let s = '';
  if (!node) return s;
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.localName === 't') return node.textContent || '';
  kids(node).forEach((k) => { s += textOf(k); });
  return s;
}

function runHTML(r) {
  const pr = first(r, 'rPr');
  const styEl = pr ? first(pr, 'sty') : null;
  const sty = styEl ? valOf(styEl) : '';
  const raw = textOf(r);
  const t = raw.replace(/\s+/g, '');
  if (!t) return '';
  if (/^[0-9]+([.,][0-9]+)?$/.test(t)) return '<mn>' + esc(t) + '</mn>';
  if (t.length === 1 && /[^\W\d_]/u.test(t)) {
    return '<mi' + (sty === 'p' ? ' mathvariant="normal"' : '') + '>' + esc(t) + '</mi>';
  }
  if (OPS.test(t)) return '<mo>' + esc(t) + '</mo>';
  const word = raw.trim();
  if (word.length === 1) return '<mo>' + esc(word) + '</mo>';
  return '<mtext>' + esc(word) + '</mtext>';
}

/* Значения в формулах записаны атрибутом «m:val», а не «val» — читаем
   значение по местному имени, иначе знак суммы или скобки потеряются. */
function valOf(node) {
  if (!node || !node.attributes) return '';
  const at = node.attributes;
  for (let i = 0; i < at.length; i++) {
    const a = at[i];
    if (a.localName === 'val' || a.name === 'm:val' || a.name === 'val') return a.value || '';
  }
  return '';
}

function attr(node, name, def) {
  const v = valOf(node);
  return v === '' || v == null ? def : v;
}

function render(node) {
  const n = node.localName;
  switch (n) {
    case 'oMathPara': case 'oMath': case 'e': case 'num': case 'den':
    case 'sub': case 'sup': case 'deg': case 'lim': case 'fName': case 'mr':
    case 'groupChr': case 'box': case 'borderBox':
      return kids(node).filter((k) => !/Pr$/.test(k.localName)).map(render).join('');
    case 'r':
      return runHTML(node);
    case 'f': {
      return '<mfrac>' + rl(lead(node, 'num', ['den'])) + rl(tail(node, 'den')) + '</mfrac>';
    }
    case 'sSup': {
      return '<msup>' + rl(lead(node, 'e', ['sup'])) + rl(tail(node, 'sup')) + '</msup>';
    }
    case 'sSub': {
      return '<msub>' + rl(lead(node, 'e', ['sub'])) + rl(tail(node, 'sub')) + '</msub>';
    }
    case 'sSubSup': {
      return '<msubsup>' + rl(lead(node, 'e', ['sub', 'sup'])) + rl(tail(node, 'sub')) +
        rl(tail(node, 'sup')) + '</msubsup>';
    }
    case 'rad': {
      const pr = first(node, 'radPr');
      const hide = !!(pr && first(pr, 'degHide'));
      const deg = first(node, 'deg');
      const e = rl(lead(node, 'e', ['deg']));
      const degText = deg ? textOf(deg).replace(/\s+/g, '') : '';
      if (hide || !degText) return '<msqrt>' + e + '</msqrt>';
      return '<mroot>' + e + render(deg) + '</mroot>';
    }
    case 'nary': {
      const pr = first(node, 'naryPr');
      const chr = attr(pr ? first(pr, 'chr') : null, 'val', '∑');
      const loc = attr(pr ? first(pr, 'limLoc') : null, 'val', 'undOvr');
      const sb = first(node, 'sub');
      const sp = first(node, 'sup');
      const e = first(node, 'e') ? [first(node, 'e')] : after(node, ['sub', 'sup']);
      const lo = sb ? render(sb) : '<mrow/>';
      const hi = sp ? render(sp) : '<mrow/>';
      const op = loc === 'undOvr' || loc === ''
        ? '<munderover><mo>' + esc(chr) + '</mo>' + lo + hi + '</munderover>'
        : '<msubsup><mo>' + esc(chr) + '</mo>' + lo + hi + '</msubsup>';
      return '<mrow>' + op + e.map(render).join('') + '</mrow>';
    }
    case 'd': {
      const pr = first(node, 'dPr');
      const beg = attr(pr ? first(pr, 'begChr') : null, 'val', '(');
      const end = attr(pr ? first(pr, 'endChr') : null, 'val', ')');
      const inner = kids(node).filter((k) => k.localName !== 'dPr').map(render).join('');
      return '<mrow><mo>' + esc(beg) + '</mo>' + inner + '<mo>' + esc(end) + '</mo></mrow>';
    }
    case 'm': {
      const rows = kids(node).filter((k) => k.localName === 'mr');
      if (!rows.length) return '';
      return '<mtable>' + rows.map((r) => '<mtr>' + kids(r)
        .map((c) => '<mtd>' + render(c) + '</mtd>').join('') + '</mtr>').join('') + '</mtable>';
    }
    case 'acc': {
      const pr = first(node, 'accPr');
      const chr = attr(pr ? first(pr, 'chr') : null, 'val', '^');
      return '<mover accent="true">' + rl(lead(node, 'e', [])) + '<mo>' + esc(chr) + '</mo></mover>';
    }
    case 'bar': {
      return '<mover>' + rl(lead(node, 'e', [])) + '<mo>¯</mo></mover>';
    }
    case 'limLow': {
      const l = first(node, 'lim');
      return '<munder>' + rl(lead(node, 'e', ['lim'])) + (l ? render(l) : '<mrow/>') + '</munder>';
    }
    case 'limUpp': {
      const l = first(node, 'lim');
      return '<mover>' + rl(lead(node, 'e', ['lim'])) + (l ? render(l) : '<mrow/>') + '</mover>';
    }
    case 'func': {
      const f = first(node, 'fName'); const e = first(node, 'e');
      return '<mrow>' + (f ? render(f) : '') + (e ? render(e) : '') + '</mrow>';
    }
    default:
      return kids(node).map(render).join('');
  }
}

/* Как формула выглядит строкой в показе: знаки суммы и интеграла, скобки
   матрицы и пределы записаны не текстом, а в свойствах, поэтому собираем их
   отдельно — иначе абзац с формулой не найти на странице. */
function visibleText(node) {
  if (!node) return '';
  if (node.nodeType === 3) return node.nodeValue || '';
  if (node.localName === 't') return node.textContent || '';
  const n = node.localName;
  if (n === 'nary') {
    const pr = first(node, 'naryPr');
    const chr = attr(pr ? first(pr, 'chr') : null, 'val', '∑');
    return chr + visibleText(first(node, 'sub')) + visibleText(first(node, 'sup')) +
      visibleText(first(node, 'e'));
  }
  if (n === 'd') {
    const pr = first(node, 'dPr');
    const beg = attr(pr ? first(pr, 'begChr') : null, 'val', '(');
    const end = attr(pr ? first(pr, 'endChr') : null, 'val', ')');
    return beg + kids(node).filter((k) => k.localName !== 'dPr')
      .map(visibleText).join('') + end;
  }
  return kids(node).filter((k) => !/Pr$/.test(k.localName)).map(visibleText).join('');
}

/* Формулы файла по порядку следования: текст (для поиска абзаца на странице)
   и готовая запись формулы. */
export async function docxEquations(bytes) {
  try {
    const zip = await JSZip.loadAsync(bytes);
    const f = zip.file('word/document.xml');
    if (!f) return [];
    const xml = await f.async('string');
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const list = doc.getElementsByTagNameNS('*', 'oMathPara');
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const math = first(p, 'oMath') || p;
      const body = render(math);
      if (!body) continue;
      out.push({
        text: visibleText(p).replace(/\s+/g, ''),
        mathml: '<math xmlns="http://www.w3.org/1998/Math/MathML" display="block">' + body + '</math>'
      });
    }
    return out;
  } catch (e) { return []; }
}

/* Подставляем формулы в готовые абзацы: абзац узнаём по его тексту, поэтому
   порядок и число формул должны совпасть с файлом. */
export function applyEquations(root, list) {
  if (!root || !list || !list.length) return 0;
  const nodes = root.querySelectorAll('p,h1,h2,h3,h4,h5,h6');
  let used = 0;
  list.forEach((eq) => {
    if (!eq || !eq.text) return;
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (el.__docxEq) continue;
      if ((el.textContent || '').replace(/\s+/g, '') !== eq.text) continue;
      el.__docxEq = 1;
      el.innerHTML = '<span class="docx-eq">' + eq.mathml + '</span>';
      used++;
      break;
    }
  });
  return used;
}

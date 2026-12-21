/* ============================================================
   Снимок файла для записи в истории.

   Одна картинка на любой файл: у картинок — сама картинка (её берут
   отдельно), у остальных — как выглядит их показ: первые строки текста,
   перечень записей упаковки или страница-заготовка для тех видов, где
   строк у нас нет. Поэтому в ленте недавних не приходится разбирать
   строки и перечни: там всегда картинка, и что за файл — видно сразу.
   ============================================================ */

import { histWord, histSnip, histTextFromHtml } from './history.js';

const W = 320;
const H = 180;
const INK = '#1f2430';
const DIM = '#8a90a0';
const RULE = '#c6ccd8';
const PAPER = '#ffffff';
const BACK = '#eef0f4';

function drawLines(g, lines) {
  g.font = '9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
  g.fillStyle = INK;
  g.textBaseline = 'top';
  let y = 32;
  for (let i = 0; i < lines.length && y < H - 24; i++) {
    let ln = String(lines[i] == null ? '' : lines[i]).replace(/\s+/g, ' ').trim();
    if (!ln) continue;
    while (ln.length > 4 && g.measureText(ln).width > W - 20) ln = ln.slice(0, ln.length - 1);
    g.fillText(ln, 10, y);
    y += 13;
  }
}

/* Страница-заготовка: вид, у которого строк у нас нет (например, снимок
   самого документа), всё равно получает узнаваемую картинку. */
function drawPaper(g) {
  g.fillStyle = PAPER;
  g.fillRect(10, 30, W - 20, H - 30 - 20);
  g.fillStyle = RULE;
  const widths = [0.92, 0.7, 0.84, 0.56, 0.9, 0.64, 0.95, 0.48, 0.8];
  let y = 42;
  for (let i = 0; i < widths.length && y < H - 26; i++) {
    g.fillRect(20, y, Math.round((W - 40) * widths[i]), 4);
    y += 13;
  }
}

/* Снимок файла. Что рисуем, решает вид файла:
   — перечень записей, если он есть (упаковка);
   — первые строки, если есть текст;
   — иначе страница-заготовка. В любом случае картинка узнаваемая,
     с названием файла внизу. */
export function fileSnap(o) {
  const opt = o || {};
  try {
    const c = document.createElement('canvas');
    c.width = W;
    c.height = H;
    const g = c.getContext('2d');
    if (!g) return '';
    g.fillStyle = BACK;
    g.fillRect(0, 0, W, H);
    g.fillStyle = PAPER;
    g.fillRect(0, 0, W, H - 18);
    /* Шапка: что за файл — словом; и окончание имени, если оно есть. */
    g.textBaseline = 'top';
    g.font = '600 11px system-ui, -apple-system, Segoe UI, sans-serif';
    g.fillStyle = INK;
    g.fillText(histWord(opt.mode).toUpperCase(), 10, 10);
    const ex = String(opt.ext || '').toUpperCase().slice(0, 14);
    if (ex) {
      g.font = '11px ui-monospace, monospace';
      g.fillStyle = DIM;
      g.fillText(ex, W - 10 - g.measureText(ex).width, 10);
    }
    /* Тело снимка. */
    let lines = null;
    if (Array.isArray(opt.list) && opt.list.length) lines = opt.list.slice(0, 9);
    if (!lines && Array.isArray(opt.lines) && opt.lines.length) lines = opt.lines.slice(0, 9);
    if (!lines && opt.text) lines = histSnip(opt.text);
    if (!lines && opt.html) lines = histSnip(histTextFromHtml(opt.html));
    if (lines && lines.length) drawLines(g, lines);
    else drawPaper(g);
    /* Подвал: имя файла — чтобы запись узнавалась и по картинке. */
    g.font = '9px system-ui, -apple-system, Segoe UI, sans-serif';
    g.fillStyle = DIM;
    let nm = String(opt.name || '');
    while (nm.length > 6 && g.measureText(nm).width > W - 20) nm = nm.slice(0, nm.length - 1);
    g.fillText(nm, 10, H - 14);
    return c.toDataURL('image/jpeg', 0.72);
  } catch (e) { return ''; }
}

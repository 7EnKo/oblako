/* ============================================================
   Снимок файла для записи в истории.

   Снимок — это маленькая копия того, что человек видел в боковой панели:
   тёмная панель, полоса с именем файла и кнопками, а внутри — то же
   содержимое (текст, перечень записей упаковки, страница документа).
   По нему и узнаёшь файл: «а, это тот самый текст / тот самый архив».
   У картинок в истории лежит сама картинка (её берут отдельно), а сюда
   попадают только те картинки, для которых настоящий снимок не вышел.
   ============================================================ */

import { histWord, histSnip, histTextFromHtml } from './history.js';

const W = 320;
const H = 180;
/* Рисуем в двойном размере: на странице снимок занимает около 540 точек в
   ширину, и снимок в 320 точек приходилось растягивать — буквы и строки
   расплывались. Разметка остаётся прежней, увеличивается только полотно. */
const SCALE = 2;

/* Палитра — та же, что у панели на странице (см. app.css). */
const BG = '#0a0d12';
const PANEL = '#0f141b';
const BAR = '#131a24';
const LINE = '#1c2431';
const LINE2 = '#28323f';
const TEXT = '#e8edf5';
const TEXT2 = '#b7c2d4';
const MUTED = '#8b97ab';
const CODE = '#0c1016';
const PAPER = '#ffffff';
const RULE = '#c6ccd8';

/* Скруглённый прямоугольник: в canvas он есть не везде. */
function rr(g, x, y, w, h, r) {
  const k = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + k, y);
  g.lineTo(x + w - k, y);
  g.quadraticCurveTo(x + w, y, x + w, y + k);
  g.lineTo(x + w, y + h - k);
  g.quadraticCurveTo(x + w, y + h, x + w - k, y + h);
  g.lineTo(x + k, y + h);
  g.quadraticCurveTo(x, y + h, x, y + h - k);
  g.lineTo(x, y + k);
  g.quadraticCurveTo(x, y, x + k, y);
  g.closePath();
}

function clip(g, s, maxW) {
  let t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  if (g.measureText(t).width <= maxW) return t;
  while (t.length > 1 && g.measureText(t + '…').width > maxW) t = t.slice(0, t.length - 1);
  return t + '…';
}

/* Строки текста в тёмном блоке — как код в панели. */
function drawText(g, lines, top, bottom) {
  rr(g, 10, top, W - 20, bottom - top, 8);
  g.fillStyle = CODE;
  g.fill();
  g.strokeStyle = LINE;
  g.lineWidth = 1;
  g.stroke();
  g.font = '8.5px ui-monospace, SFMono-Regular, Menlo, monospace';
  g.textBaseline = 'top';
  g.fillStyle = TEXT2;
  let y = top + 7;
  for (let i = 0; i < lines.length && y < bottom - 10; i++) {
    const ln = clip(g, lines[i], W - 34);
    if (!ln) continue;
    g.fillText(ln, 18, y);
    y += 10.5;
  }
}

/* Перечень записей упаковки — рядками, как в панели. */
function drawList(g, rows, top, bottom) {
  let y = top;
  for (let i = 0; i < rows.length && y < bottom - 12; i++) {
    rr(g, 10, y, W - 20, 14, 5);
    g.fillStyle = BAR;
    g.fill();
    g.strokeStyle = LINE;
    g.lineWidth = 1;
    g.stroke();
    g.font = '8.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    g.textBaseline = 'middle';
    g.fillStyle = TEXT;
    g.fillText(clip(g, rows[i], W - 34), 16, y + 7.5);
    y += 17;
  }
}

/* Страница документа: белый лист посреди тёмной панели — так её и видно. */
function drawPaper(g, top, bottom) {
  const pw = 190, px = (W - pw) / 2, ph = bottom - top;
  rr(g, px, top, pw, ph, 6);
  g.fillStyle = PAPER;
  g.fill();
  g.fillStyle = RULE;
  const widths = [0.92, 0.7, 0.84, 0.56, 0.9, 0.64, 0.95, 0.48, 0.8];
  let y = top + 12;
  for (let i = 0; i < widths.length && y < bottom - 8; i++) {
    g.fillRect(px + 12, y, Math.round((pw - 24) * widths[i]), 4);
    y += 13;
  }
}

/* Картинка, для которой настоящий снимок не вышел: рамка снимка. */
function drawPic(g, top, bottom) {
  const h = Math.min(bottom - top, 118), y = top + Math.max(0, (bottom - top - h) / 2);
  rr(g, 10, y, W - 20, h, 8);
  const gr = g.createLinearGradient(0, y, 0, y + h);
  gr.addColorStop(0, '#1b2a44');
  gr.addColorStop(1, '#22344f');
  g.fillStyle = gr;
  g.fill();
  g.strokeStyle = LINE2;
  g.lineWidth = 1;
  g.stroke();
  g.fillStyle = '#4d84ff';
  g.beginPath(); g.arc(W - 54, y + 26, 9, 0, Math.PI * 2); g.fill();
  g.fillStyle = '#2c4a7a';
  g.beginPath();
  g.moveTo(22, y + h - 8); g.lineTo(78, y + 40); g.lineTo(120, y + h - 8);
  g.closePath(); g.fill();
  g.fillStyle = '#356095';
  g.beginPath();
  g.moveTo(96, y + h - 8); g.lineTo(152, y + 52); g.lineTo(210, y + h - 8);
  g.closePath(); g.fill();
}

/* Звук: ряд столбиков, как у записи. */
function drawAudio(g, top, bottom) {
  const mid = (top + bottom) / 2;
  g.fillStyle = '#4d84ff';
  const hs = [10, 22, 34, 18, 44, 26, 12, 38, 28, 16, 30, 20, 8, 24, 14];
  const step = (W - 60) / hs.length;
  for (let i = 0; i < hs.length; i++) {
    const h = hs[i];
    g.fillRect(30 + i * step, mid - h / 2, Math.max(3, step - 4), h);
  }
}

/* Видео: кадр с кнопкой пускать. */
function drawVideo(g, top, bottom) {
  const h = Math.min(bottom - top, 118), y = top + Math.max(0, (bottom - top - h) / 2);
  rr(g, 10, y, W - 20, h, 8);
  g.fillStyle = '#0c1016';
  g.fill();
  g.strokeStyle = LINE2;
  g.lineWidth = 1;
  g.stroke();
  g.fillStyle = '#4d84ff';
  g.beginPath();
  g.moveTo(W / 2 - 9, y + h / 2 - 12);
  g.lineTo(W / 2 + 13, y + h / 2);
  g.lineTo(W / 2 - 9, y + h / 2 + 12);
  g.closePath(); g.fill();
}

/* Снимок файла: тёмная панель просмотра в миниатюре.
   Что внутри — решает вид файла: перечень записей упаковки, первые строки
   текста, страница документа или рамка снимка. */
export function fileSnap(o) {
  const opt = o || {};
  try {
    const c = document.createElement('canvas');
    c.width = W * SCALE;
    c.height = H * SCALE;
    const g = c.getContext('2d');
    if (!g) return '';
    g.scale(SCALE, SCALE);
    /* Поле страницы вокруг панели. */
    g.fillStyle = BG;
    g.fillRect(0, 0, W, H);
    /* Панель. */
    rr(g, 4, 5, W - 8, H - 10, 10);
    g.fillStyle = PANEL;
    g.fill();
    g.strokeStyle = LINE2;
    g.lineWidth = 1;
    g.stroke();
    /* Полоса шапки: имя файла слева, кнопки справа. */
    g.save();
    rr(g, 5, 6, W - 10, 24, 9);
    g.clip();
    g.fillStyle = BAR;
    g.fillRect(5, 6, W - 10, 24);
    g.restore();
    g.fillStyle = LINE;
    g.fillRect(5, 30, W - 10, 1);
    g.textBaseline = 'middle';
    g.font = '600 9px system-ui, -apple-system, Segoe UI, sans-serif';
    g.fillStyle = TEXT;
    g.fillText(clip(g, opt.name || histWord(opt.mode), W - 130), 13, 18.5);
    /* Кнопки в шапке: две «словом» и пара значков. */
    g.font = '7.5px system-ui, -apple-system, Segoe UI, sans-serif';
    let bx = W - 14;
    for (const w of [12, 12]) { g.fillStyle = LINE2; g.fillRect(bx - w, 12.5, w, 12); bx -= w + 5; }
    for (const label of ['Поделиться', 'История']) {
      const tw = g.measureText(label).width + 10;
      bx -= tw;
      rr(g, bx, 12.5, tw, 12, 4);
      g.fillStyle = PANEL;
      g.fill();
      g.strokeStyle = LINE2;
      g.lineWidth = 1;
      g.stroke();
      g.fillStyle = TEXT2;
      g.fillText(label, bx + 5, 19);
      bx -= 5;
    }
    /* Тело: то же, что человек видел в панели. */
    const top = 38, bottom = H - 10;
    const mode = String(opt.mode || '');
    let lines = null;
    if (Array.isArray(opt.lines) && opt.lines.length) lines = opt.lines.slice(0, 12);
    if (!lines && opt.text) lines = histSnip(opt.text);
    if (!lines && opt.html) lines = histSnip(histTextFromHtml(opt.html));
    if (Array.isArray(opt.list) && opt.list.length) drawList(g, opt.list.slice(0, 8), top, bottom);
    else if (mode === 'pic') drawPic(g, top, bottom);
    else if (mode === 'video') drawVideo(g, top, bottom);
    else if (mode === 'audio') drawAudio(g, top, bottom);
    else if (lines && lines.length) drawText(g, lines, top, bottom);
    else drawPaper(g, top, bottom);
    /* Снимок — почти одни ровные поля и мелкие буквы: WebP передаёт их
       чётко и весит меньше; где его нет — обычный JPEG. */
    const webp = c.toDataURL('image/webp', 0.9);
    if (webp.indexOf('data:image/webp') === 0) return webp;
    return c.toDataURL('image/jpeg', 0.86);
  } catch (e) { return ''; }
}

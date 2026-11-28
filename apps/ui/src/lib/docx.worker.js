/* Фоновый разбор файла Word: тяжёлая работа идёт отдельно от окна, поэтому
   страница не замирает, пока документ собирается. Картинки не тащим в текст
   готовой разметкой — отдаём их отдельно, а показываем уже по мере прокрутки. */
import mammoth from 'mammoth/mammoth.browser.js';
import { DOCX_STYLE_MAP } from './docxmap.js';

/* Крошечная пустышка вместо настоящей картинки: место занимает, вес не несёт. */
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

/* Байты картинки приводим к обычному буферу: только его и можно передать
   из потока в поток без копирования. */
function asBuffer(b) {
  if (!b) return null;
  if (b instanceof ArrayBuffer) return b;
  if (ArrayBuffer.isView(b)) {
    return b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b.buffer : new Uint8Array(b).slice().buffer;
  }
  return null;
}

self.onmessage = async (ev) => {
  const buf = ev.data && ev.data.buf;
  const images = [];
  const convertImage = mammoth.images.imgElement((img) => img.readAsArrayBuffer().then((bytes) => {
    const at = images.push({ type: img.contentType || 'image/png', buf: asBuffer(bytes) }) - 1;
    return { src: BLANK, 'data-di': String(at) };
  }));
  try {
    const r = await mammoth.convertToHtml({ arrayBuffer: buf }, { styleMap: DOCX_STYLE_MAP, convertImage });
    const parts = images.map((im) => ({ type: im.type, buf: im.buf }));
    const move = parts.map((im) => im.buf).filter(Boolean);
    /* Замечания разбора отдаём наружу: по ним видно, что именно не удалось
       показать, — иначе формулы и фигуры пропадали бы молча. */
    self.postMessage({ ok: true, html: r.value || '', images: parts, messages: r.messages || [] }, move);
  } catch (err) {
    self.postMessage({ ok: false, error: String((err && err.message) || err).slice(0, 200) });
  }
};

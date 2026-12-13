import mammoth from 'mammoth/mammoth.browser.js';
import { DOCX_STYLE_MAP } from '../../src/lib/docxmap.js';
const BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
self.onmessage = async (ev) => {
  const images = [];
  const convertImage = mammoth.images.imgElement((img) => img.readAsArrayBuffer().then((bytes) => {
    const at = images.push({ type: img.contentType || 'image/png', buf: bytes }) - 1;
    return { src: BLANK, 'data-di': String(at) };
  }));
  try {
    const r = await mammoth.convertToHtml({ arrayBuffer: ev.data.buf }, { styleMap: DOCX_STYLE_MAP, convertImage });
    const parts = images.map((im) => ({ type: im.type, buf: im.buf }));
    const move = parts.map((p) => p.buf).filter(Boolean);
    try { self.postMessage({ ok: true, len: (r.value || '').length, imgs: parts.length, move: move.length, kinds: parts.map((p) => p.type + ':' + (p.buf ? p.buf.byteLength : 'нет')) }, move); }
    catch (e2) { self.postMessage({ ok: false, where: 'передача', error: String(e2 && e2.message || e2) }); }
  } catch (e) {
    self.postMessage({ ok: false, error: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 400) });
  }
};

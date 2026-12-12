import JSZip from 'jszip';

/* Перепаковка архива tar в zip.
   Служба облака не умеет разбирать вложение-архив формата tar: на такой файл
   агент отвечает отказом («convert file err»), и вопрос не уходит. Проверено
   по одному: .tar, .tgz, .tar.gz и даже тот же tar под чужим именем служба
   отклоняет (смотрит содержимое, а не имя), а .zip и обычные файлы принимает.
   Поэтому архив tar перед отправкой перепаковываем в zip прямо в браузере. */

/* Имена, которые заведомо достаём из tar (или из сжатого tar). */
const TAR_NAME = /\.(tar|tgz|tbz2|txz|tzst|tar\.(gz|bz2|xz|zst|lz|lzma))$/i;

/* Перепаковывать в браузере большие архивы незачем — говорим прямо. */
const ZIP_MAX = 200 * 1024 * 1024;

function txt(u8, from, len) {
  const out = [];
  for (let i = 0; i < len && from + i < u8.length; i++) {
    const b = u8[from + i];
    if (!b) break;
    out.push(b);
  }
  try {
    return new TextDecoder('utf-8').decode(new Uint8Array(out));
  } catch (e) {
    let s = '';
    out.forEach((b) => { s += String.fromCharCode(b); });
    return s;
  }
}

function oct(u8, from, len) {
  const s = txt(u8, from, len).replace(/[^0-7]/g, '');
  return s ? parseInt(s, 8) : 0;
}

/* Похоже ли на архив tar: по имени или по содержимому (метка «ustar»).
   Имя нужно потому, что сжатый tar (gzip) внутри себя метки не показывает. */
export async function looksTar(file) {
  if (!file) return false;
  const name = String(file.name || '');
  if (TAR_NAME.test(name)) return true;
  try {
    const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
    if (head.length >= 266 && txt(head, 257, 5).indexOf('ustar') === 0) return true;
    if (head[0] === 0x1f && head[1] === 0x8b && TAR_NAME.test(name)) return true;
  } catch (e) { /* не прочитали — тогда решает имя */ }
  return false;
}

/* Разбор содержимого tar: записи идут блоками по 512 байт. */
function parseTar(buf) {
  const out = [];
  let p = 0;
  let longName = '';
  while (p + 512 <= buf.length) {
    const name = (longName || txt(buf, p, 100)).trim();
    longName = '';
    const size = oct(buf, p + 124, 12);
    const type = String.fromCharCode(buf[p + 156] || 48);
    if (!name && !size) break;                       /* конец архива */
    const dataAt = p + 512;
    const nextAt = dataAt + ((size + 511) & ~511);
    if (type === 'L') { longName = txt(buf, dataAt, size); p = nextAt; continue; }
    if (type === 'x' || type === 'g') { p = nextAt; continue; }
    if ((type === '0' || type === '7') && size > 0) {
      out.push({ name: name.replace(/^\.\//, ''), bytes: buf.slice(dataAt, dataAt + size) });
    }
    p = nextAt;
  }
  return out;
}

/* Собрать из tar zip. Возвращает готовый файл — его и прикладываем к вопросу. */
export async function tarToZip(file, onStep) {
  const step = onStep || (() => {});
  if (!file) throw new Error('файл не выбран');
  if ((file.size || 0) > ZIP_MAX) throw new Error('архив больше 200 МБ — перепакуйте его в zip вручную');
  let buf = new Uint8Array(await file.arrayBuffer());
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    if (typeof DecompressionStream !== 'function') throw new Error('сжатый архив здесь не распаковать — перепакуйте в zip вручную');
    step('распаковка');
    const out = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    buf = new Uint8Array(out);
  }
  step('разбор');
  const entries = parseTar(buf);
  if (!entries.length) throw new Error('внутри архива не нашлось файлов');
  step('сборка');
  const zip = new JSZip();
  entries.forEach((e) => zip.file(e.name, e.bytes));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  const name = String(file.name || 'архив').replace(TAR_NAME, '') + '.zip';
  return new File([blob], name, { type: 'application/zip' });
}

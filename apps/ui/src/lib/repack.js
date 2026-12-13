import JSZip from 'jszip';

/* Перепаковка архива tar в zip.
   Служба облака не умеет разбирать вложение-архив формата tar: на такой файл
   агент отвечает отказом («convert file err»), и вопрос не уходит. Проверено
   по одному: .tar, .tgz, .tar.gz и даже тот же tar под чужим именем служба
   отклоняет (смотрит содержимое, а не имя), а .zip и обычные файлы принимает.
   Поэтому архив tar перед отправкой перепаковываем в zip прямо в браузере. */

/* Имена, которые заведомо достаём из tar (или из сжатого tar). */
const TAR_NAME = /\.(tar|tgz|tbz2|txz|tzst|tar\.(gz|bz2|xz|zst|lz|lzma))$/i;

/* Проверено по одному: служба отклоняет не только tar, а всё сжатое —
   обычные .gz и .bz2 без архива тоже (и даже те же байты под именем .txt).
   Смотрим по содержимому, а по имени лишь подсказываем вид. */
const GZ_NAME = /\.(gz|tgz|tar\.gz)$/i;
/* Архивы rar служба тоже не принимает: смотрим и по имени, и по метке. */
const RAR_NAME = /\.rar$/i;
const PACK_NAME = /\.(bz2|tbz2|xz|txz|zst|tzst|lz|lzma|tar\.(bz2|xz|zst|lz|lzma))$/i;

/* Метки сжатия в первых байтах: gzip — 1f 8b, bzip2 — «BZh», xz — fd 37 7a 58,
   zstd — 28 b5 2f fd. Такой вид служба не принимает. */
export function marksOf(head) {
  if (!head || head.length < 4) return '';
  if (head[0] === 0x52 && head[1] === 0x61 && head[2] === 0x72 && head[3] === 0x21) return 'rar';
  if (head[0] === 0x1f && head[1] === 0x8b) return 'gzip';
  if (head[0] === 0x42 && head[1] === 0x5a && head[2] === 0x68) return 'bzip2';
  if (head[0] === 0xfd && head[1] === 0x37 && head[2] === 0x7a && head[3] === 0x58) return 'xz';
  if (head[0] === 0x28 && head[1] === 0xb5 && head[2] === 0x2f && head[3] === 0xfd) return 'zstd';
  return '';
}

/* Какой это сжатый файл и умеем ли мы его перепаковать:
   'tar' — архив tar (в том числе сжатый gzip), 'gz' — обычный gzip,
   'other' — сжатое, но не gzip (распаковать в браузере нечем),
   '' — обычный файл. */
export async function looksPacked(file) {
  if (!file) return '';
  const name = String(file.name || '');
  let mark = '';
  try {
    mark = marksOf(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
  } catch (e) { /* не прочитали — решим по имени */ }
  if (mark === 'rar' || RAR_NAME.test(name)) return 'rar';
  if (TAR_NAME.test(name)) return (mark === 'gzip' || name.toLowerCase().indexOf('.tgz') > 0 || /\.tar\.gz$/i.test(name) || /\.tar$/i.test(name)) ? 'tar' : 'other';
  if (mark === 'gzip' || GZ_NAME.test(name)) return 'gz';
  if (mark === 'bzip2' || mark === 'xz' || mark === 'zstd' || PACK_NAME.test(name)) return 'other';
  try {
    const head = new Uint8Array(await file.slice(0, 512).arrayBuffer());
    if (head.length >= 266 && txt(head, 257, 5).indexOf('ustar') === 0) return 'tar';
  } catch (e) { /* не прочитали — считаем обычным */ }
  return '';
}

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

/* Обычный gzip (не архив): распаковываем и сворачиваем в zip — такой файл
   агент принимает. Имя берём из имени исходного файла. */
export async function gzToZip(file, onStep) {
  const step = onStep || (() => {});
  if (!file) throw new Error('файл не выбран');
  if ((file.size || 0) > ZIP_MAX) throw new Error('файл больше 200 МБ — распакуйте его в zip вручную');
  if (typeof DecompressionStream !== 'function') throw new Error('сжатый файл здесь не распаковать — сделайте zip вручную');
  const raw = new Uint8Array(await file.arrayBuffer());
  if (!(raw[0] === 0x1f && raw[1] === 0x8b)) throw new Error('это не gzip');
  step('распаковка');
  const out = await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  const bytes = new Uint8Array(out);
  step('сборка');
  const base = String(file.name || 'файл').replace(/\.gz$/i, '');
  const zip = new JSZip();
  zip.file(base || 'файл', bytes);
  const blob = await zip.generateAsync({ type: 'blob', compression: 'STORE' });
  return new File([blob], (base || 'файл') + '.zip', { type: 'application/zip' });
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

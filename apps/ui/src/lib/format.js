/* Размер, дата и вид значка — по имени файла и типу. */

export function humanSize(bytes) {
  const b = Number(bytes) || 0;
  if (b < 1) return '—';
  const units = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
  let i = 0, v = b;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const s = v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1).replace('.', ',');
  return s + ' ' + units[i];
}

export function humanDate(sec) {
  const t = Number(sec) || 0;
  if (!t) return '—';
  const d = new Date(t * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return p(d.getDate()) + '.' + p(d.getMonth() + 1) + '.' + d.getFullYear() + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

export function humanAgo(sec) {
  const t = Number(sec) || 0;
  if (!t) return '';
  const diff = Math.floor(Date.now() / 1000) - t;
  if (diff < 3600) return 'только что';
  if (diff < 86400) return Math.floor(diff / 3600) + ' ч назад';
  if (diff < 2592000) return Math.floor(diff / 86400) + ' дн назад';
  return humanDate(t).slice(0, 10);
}

const SETS = [
  ['pic', ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic', 'tif', 'tiff', 'raw']],
  ['video', ['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v', 'ts', 'mpg', 'mpeg', '3gp']],
  ['audio', ['mp3', 'wav', 'flac', 'aac', 'ogg', 'm4a', 'wma', 'opus']],
  ['doc', ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'rtf', 'csv', 'odt', 'md', 'epub']],
  ['zip', ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso']]
];

export function kindOf(item) {
  if (item && item.isdir) return { kind: 'folder', cls: 'i-folder', label: 'Папка', ext: '' };
  const name = String((item && item.server_filename) || '');
  const ext = (name.split('.').pop() || '').toLowerCase();
  for (const [kind, list] of SETS) if (list.indexOf(ext) !== -1) return { kind, cls: 'i-' + kind, label: kindLabel(kind), ext };
  return { kind: 'file', cls: 'i-file', label: 'Файл', ext };
}

function kindLabel(kind) {
  return { pic: 'Картинка', video: 'Видео', audio: 'Звук', doc: 'Документ', zip: 'Архив', file: 'Файл' }[kind] || 'Файл';
}

/* Верное окончание: 1 файл, 2 файла, 5 файлов. */
export function plural(n, one, few, many) {
  const x = Math.abs(Number(n) || 0) % 100;
  const y = x % 10;
  if (x > 10 && x < 20) return many;
  if (y > 1 && y < 5) return few;
  if (y === 1) return one;
  return many;
}

/* Соединить путь и имя, убрать двойные косые. */
export function join(dir, name) {
  const base = dir === '/' ? '' : String(dir || '').replace(/\/+$/, '');
  return (base + '/' + name).replace(/\/{2,}/g, '/');
}

/* Цепочка «Мои файлы / Папка / Вложенная» для навигации. */
export function chain(dir) {
  const parts = String(dir || '/').split('/').filter(Boolean);
  const out = [{ name: 'Мои файлы', path: '/' }];
  let acc = '';
  for (const p of parts) { acc += '/' + p; out.push({ name: p, path: acc }); }
  return out;
}

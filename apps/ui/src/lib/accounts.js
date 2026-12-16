/* ============================================================
   Аккаунты зеркала: список, переключение, добавление.

   Наборы печенек хранит служба на сервере, а страница лишь держит
   пометку, какой набор выбран, — по ней настройка подставляет нужные
   печеньки в запросы к хранилищу. Поэтому переключение мгновенное и
   без повторного входа.
   ============================================================ */

const PICK = 'tb_acc';                 /* пометка выбранного аккаунта */
const YEAR = 60 * 60 * 24 * 365;

function pickFromCookie() {
  try {
    const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + PICK + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]).trim() : '';
  } catch (e) { return ''; }
}

/* Пометка аккаунта: её подмешивают в имена записей браузера, чтобы
   переписка, ответы и снимки файлов разных аккаунтов не смешивались. */
export function acctTag() {
  return pickFromCookie() || '1';
}

export function currentPick() {
  return pickFromCookie();
}

export function setPick(id) {
  const v = String(id || '1');
  try {
    document.cookie = PICK + '=' + encodeURIComponent(v) + '; path=/; max-age=' + YEAR + '; samesite=lax';
    return pickFromCookie() === v;
  } catch (e) { return false; }
}

/* Переключаемся и перечитываем страницу: все данные заново берутся
   уже от имени выбранного аккаунта.

   Перечитать страницу мало одной просьбы: адрес при этом остаётся тем же
   самым, и браузер считает переход прокруткой внутри страницы — на
   странице беседы переключение из-за этого не замечалось вовсе. Поэтому
   в адрес добавляем свою метку, а номер беседы убираем: он принадлежит
   прежнему аккаунту, и после переключения ждём новый чат. */
export function switchTo(id, opts) {
  const keepHash = !!(opts && opts.keepHash);
  setPick(id);
  try {
    const u = new URL(location.href);
    u.searchParams.set('acc', String(id));
    if (!keepHash) u.hash = '';
    if (u.href !== location.href) { location.replace(u.href); return true; }
  } catch (e) { /* ниже — простая перезагрузка */ }
  try { location.reload(); } catch (e) { /* страница и так перечитывается */ }
  return true;
}

export async function list() {
  const res = await fetch('/tbaccounts/list', { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) throw new Error('список аккаунтов сейчас недоступен');
  const d = await res.json();
  const accounts = (((d && d.accounts) || [])).map((a) => ({
    id: String(a.id || ''),
    label: String(a.label || ''),
    name: String(a.name || ''),
    /* Почта аккаунта: служба хранилища отдаёт её частично скрытой
       («te***377@yandex.ru») — этого хватает, чтобы различать аккаунты. */
    email: String(a.email || ''),
    cookies: Number(a.cookies || 0)
  }));
  return { accounts: accounts, active: String((d && d.active) || '') };
}

/* Сколько занято у каждого аккаунта: короткий ответ по каждому из них. */
export async function quotas() {
  const res = await fetch('/tbaccounts/quota', { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) throw new Error('счётчики сейчас недоступны');
  const d = await res.json();
  const out = {};
  Object.keys((d && d.quotas) || {}).forEach((k) => {
    const q = d.quotas[k] || {};
    const used = Number(q.used || 0);
    const total = Number(q.total || 0);
    if (total > 0) out[String(k)] = { used: used, total: total };
  });
  return out;
}

async function act(path, body) {
  const res = await fetch('/tbaccounts' + path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {})
  });
  let d = null;
  try { d = await res.json(); } catch (e) { d = null; }
  if (!res.ok || !d || d.ok === false) throw new Error((d && d.error) || 'не получилось');
  return d;
}

export function add(label, cookie) { return act('/add', { label: label, cookie: cookie }); }
export function remove(id) { return act('/remove', { id: id }); }
export function rename(id, label) { return act('/rename', { id: id, label: label }); }

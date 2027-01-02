/* ============================================================
   Gold: баланс, задания и сбор наград.

   Всё делает служба аккаунтов под печеньками выбранного аккаунта:
   страница лишь спрашивает сведения, запускает сбор и включает или
   выключает автоматический сбор по расписанию.
   ============================================================ */

import { currentPick } from './accounts.js';

function accId(explicit) {
  return String(explicit || currentPick() || '');
}

/* Сведения о Gold: баланс, задания, магазин, прошлый сбор.
   Служба собирает их с задержкой в несколько секунд, поэтому ответ
   держится у неё минуту; fresh=true просит перечитать заново. */
export async function info(opts) {
  const o = opts || {};
  const q = new URLSearchParams();
  const a = accId(o.acc);
  if (a) q.set('acc', a);
  if (o.fresh) q.set('fresh', '1');
  const res = await fetch('/tbaccounts/gold?' + q.toString(), {
    credentials: 'same-origin', cache: 'no-store'
  });
  let d = null;
  try { d = await res.json(); } catch (e) { d = null; }
  if (!res.ok || !d || d.ok === false) {
    throw new Error((d && d.error) || 'сведения о Gold сейчас недоступны');
  }
  return d;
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

/* Запустить сбор сейчас (он идёт в отдельном ходе, страница не ждёт). */
export function run(acc) {
  return act('/gold/run', { acc: accId(acc) });
}

/* Включить или выключить автоматический сбор по расписанию. */
export function setAuto(on, acc) {
  return act('/gold/auto', { acc: accId(acc), on: !!on });
}

/* Задания приложения (Vault, загрузка файлов, TeraTV, просмотр видео и т.д.) —
   свой отдельный выключатель автосбора и свой отдельный запуск «только их». */
export function setDaily(on, acc) {
  return act('/gold/daily', { acc: accId(acc), on: !!on });
}

export function runDaily(acc) {
  return act('/gold/dailyrun', { acc: accId(acc) });
}

/* Автоматизация игры Gem Merge на эмуляторе: состояние, запуск, остановка. */
export async function gemStatus() {
  const res = await fetch('/tbaccounts/gemmerge', {
    credentials: 'same-origin', cache: 'no-store'
  });
  let d = null;
  try { d = await res.json(); } catch (e) { d = null; }
  if (!res.ok || !d) throw new Error('состояние игры сейчас недоступно');
  return d;
}

export function gemStart() {
  return act('/gemmerge/start', {});
}

export function gemStop() {
  return act('/gemmerge/stop', {});
}

/* Ручной перезапуск приложения на эмуляторе: то же, что автоматика делает
   при рекламе и сбое. Приложение открывается заново на списке заданий, и
   бесплатная попытка снова доступна. */
export function gemRestart() {
  return act('/gemmerge/restart', {});
}

/* Ручной запуск игры из списка заданий (нажимает Play у Gem Merge). */
export function gemOpen() {
  return act('/gemmerge/game', {});
}

/* Два независимых выключателя: прохождение уровней и запуск новых партий.
   Когда оба включены — полная автоматизация, как раньше. */
export function gemAuto(play, start) {
  return act('/gemmerge/auto', { play: !!play, start: !!start });
}

/* Режим игры: auto — сам переходит на «наполняем поле» после пяти
   пройденных уровней, play — играть, fill — сыпать в центр. */
export function gemMode(mode) {
  return act('/gemmerge/mode', { mode });
}

/* Сколько партий в день играть: после этого платформа платит 1 Gold
   за уровень вместо 3, поэтому дальше скрипт сам останавливается. */
export function gemLimit(limit) {
  return act('/gemmerge/limit', { limit: Number(limit) });
}

/* Ручное управление эмулятором: касание, свайп, клавиши, текст.
   Координаты — доли экрана от 0 до 1. */
export function gemTap(x, y) {
  return act('/gemmerge/tap', { x, y });
}

export function gemSwipe(x1, y1, x2, y2, ms) {
  return act('/gemmerge/swipe', { x1, y1, x2, y2, ms });
}

export function gemKey(key) {
  return act('/gemmerge/key', { key });
}

export function gemText(text) {
  return act('/gemmerge/text', { text });
}

/* Эмулятор Android целиком: состояние и перезапуск из панели.
   Перезапуск помогает, когда после долгой работы игра начинает тормозить:
   Android поднимается заново и освобождает память. Автоматизация игры при
   этом останавливается, приложение на эмуляторе закрывается. */
export async function emuStatus() {
  const res = await fetch('/tbaccounts/emulator', {
    credentials: 'same-origin', cache: 'no-store'
  });
  let d = null;
  try { d = await res.json(); } catch (e) { d = null; }
  if (!res.ok || !d) throw new Error('состояние эмулятора сейчас недоступно');
  return d;
}

export function emuRestart() {
  return act('/emulator/restart', {});
}

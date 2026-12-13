/* ============================================================
   Общие мелочи для страницы ИИ-агента.
   Список бесед и содержимое ответов берутся у службы. На устройстве
   лежит лишь последняя показанная порция беседы: её хватает, чтобы
   показать беседу сразу после обновления страницы, а правду всё равно
   определяет служба.
   ============================================================ */

import { writable } from 'svelte/store';

/* Список бесед для левой панели. Заполняет страница ИИ-агента,
   показывает — общая рамка приложения. */
export const chatNav = writable(null);

/* Строка «Мои сообщения» в левой панели: показать/скрыть список и число сообщений. */
export const msgNav = writable(null);

/* Разовая уборка: стираем всё, что копили прежние сборки у вас на устройстве, —
   копии переписки, разборы ответов, пометки о начатых и остановленных ответах,
   место чтения. Ничего из этого больше не нужно, а оставленные записи заставили
   бы страницу показывать старые копии вместо того, что говорит служба.
   Настройки самого окна (например, язык шагов) не трогаем. */
export function wipeSnapshots() {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf('cloud.ai.') === 0) keys.push(k);
    }
    keys.forEach((k) => { try { localStorage.removeItem(k); } catch (e) { /* необязательно */ } });
  } catch (e) { /* необязательно */ }
}

/* Название беседы — по первому вопросу. */
export function titleFrom(text) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!t) return 'Новый диалог';
  return t.length > 42 ? t.slice(0, 41) + '…' : t;
}

export function when(ts) {
  const d = new Date(ts || Date.now());
  const now = new Date();
  const two = (n) => (n < 10 ? '0' + n : '' + n);
  const sameDay = d.getDate() === now.getDate() && d.getMonth() === now.getMonth();
  return (sameDay ? '' : two(d.getDate()) + '.' + two(d.getMonth() + 1) + ' ') + two(d.getHours()) + ':' + two(d.getMinutes());
}

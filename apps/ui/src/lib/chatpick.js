/* ============================================================
   Файлы, которые закрепляем в беседе.

   Выбор идёт не своей панелью в беседе, а разделом «Мои файлы»: там виден
   весь список, файл можно открыть и посмотреть до отправки, а отметить —
   сразу несколько. Отмечать можно любые файлы: если какой-то вид служба
   пока не принимает, это её дело, а не запрет на выбор.

   Отмеченное кладём сюда общей пометкой. Страница беседы забирает набор
   сразу, если она открыта, либо при первом же заходе в беседу.

   Вместе с ним передаём пометки (fs_id) тех файлов, что в беседе уже
   закреплены: раздел отмечает их заранее, чтобы человек видел, что уже
   приложено, и не закреплял один и тот же файл дважды.
   ============================================================ */

import { writable } from 'svelte/store';
import { goto } from '$app/navigation';
import { base } from '$app/paths';

/* on — сейчас идёт выбор для беседы; items — что набрали;
   already — что в беседе уже закреплено (только для показа отметок). */
export const chatPick = writable({ on: false, items: [], already: [] });

/* Из беседы уходим в «Мои файлы» и там отмечаем нужное. */
export function startPickForChat(ids) {
  const seen = [];
  (ids || []).forEach((id) => {
    if (id === null || id === undefined || id === '') return;
    if (seen.indexOf(String(id)) === -1) seen.push(String(id));
  });
  chatPick.set({ on: true, items: [], already: seen });
  goto(base + '/files');
}

/* Набор забрали — пометку гасим, чтобы он не пристал к следующей беседе. */
export function takePickForChat() {
  let got = [];
  chatPick.update((cur) => { got = (cur && cur.items) || []; return { on: false, items: [], already: [] }; });
  return got;
}

export function cancelPickForChat() {
  chatPick.set({ on: false, items: [], already: [] });
}

/* ============================================================
   Файлы, которые закрепляем в беседе.

   Выбор идёт не своей панелью в беседе, а разделом «Мои файлы»: там виден
   весь список, файл можно открыть и посмотреть до отправки, а отметить —
   сразу несколько. Отмечать можно любые файлы: если какой-то вид служба
   пока не принимает, это её дело, а не запрет на выбор.

   Отмеченное кладём сюда общей пометкой. Страница беседы забирает набор
   сразу, если она открыта, либо при первом же заходе в беседу.
   ============================================================ */

import { writable } from 'svelte/store';
import { goto } from '$app/navigation';
import { base } from '$app/paths';

/* on — сейчас идёт выбор для беседы; items — что набрали. */
export const chatPick = writable({ on: false, items: [] });

/* Из беседы уходим в «Мои файлы» и там отмечаем нужное. */
export function startPickForChat() {
  chatPick.set({ on: true, items: [] });
  goto(base + '/files');
}

/* Набор забрали — пометку гасим, чтобы он не пристал к следующей беседе. */
export function takePickForChat() {
  let got = [];
  chatPick.update((cur) => { got = (cur && cur.items) || []; return { on: false, items: [] }; });
  return got;
}

export function cancelPickForChat() {
  chatPick.set({ on: false, items: [] });
}

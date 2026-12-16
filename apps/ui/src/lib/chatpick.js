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
   already — что в беседе уже закреплено (только для показа отметок);
   alreadyItems — те же закреплённые файлы со сведениями о них: имя, размер,
     уменьшенная копия. Нужны, чтобы отметить их и в тех папках, куда человек
     не заглядывал заново; без сведений такой файл не попадал в набор и
     пропадал из вложения при повторном закреплении;
   chatId — в какую именно беседу закрепить; fresh — закрепить в новую. */
export const chatPick = writable({ on: false, items: [], already: [], alreadyItems: [], chatId: '', fresh: false });

/* Из беседы уходим в «Мои файлы» и там отмечаем нужное. Принимаем и просто
   номера, и целые сведения о файлах: по одним номерам нельзя было отметить
   уже закреплённое в другой папке — файл терялся при повторном закреплении. */
export function startPickForChat(list) {
  const seen = [];
  const seenItems = [];
  (list || []).forEach((x) => {
    const it = (x && typeof x === 'object') ? x : { fs_id: x };
    if (!it || it.fs_id === null || it.fs_id === undefined || it.fs_id === '') return;
    const id = String(it.fs_id);
    if (seen.indexOf(id) === -1) seen.push(id);
    const name = String(it.server_filename || it.title || it.filename || '');
    if (name && !seenItems.some((s) => String(s.fs_id) === id)) {
      seenItems.push({ fs_id: id, server_filename: name, size: Number(it.size || 0),
                     isdir: !!it.isdir, thumbs: it.thumbs || null });
    }
  });
  chatPick.set({ on: true, items: [], already: seen, alreadyItems: seenItems, chatId: '', fresh: false });
  goto(base + '/files');
}

/* Набор забрали — пометку гасим, чтобы он не пристал к следующей беседе.
   Вместе с набором отдаём выбранную беседу и пометку «в новую». */
export function takePickForChat() {
  let got = [];
  let cid = '';
  let fresh = false;
  chatPick.update((cur) => {
    got = (cur && cur.items) || [];
    cid = String((cur && cur.chatId) || '');
    fresh = !!(cur && cur.fresh);
    return { on: false, items: [], already: [], alreadyItems: [], chatId: '', fresh: false };
  });
  return { items: got, chatId: cid, fresh: fresh };
}

export function cancelPickForChat() {
  chatPick.set({ on: false, items: [], already: [], alreadyItems: [], chatId: '', fresh: false });
}

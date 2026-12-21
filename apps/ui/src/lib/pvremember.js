/* ============================================================
   Припомненное содержимое упаковок — общее для обеих панелей.

   Одна кладка, которой пользуются и панель облака, и панель беседы:
   — только запись прочитана, она сразу ложится в память (withRememberArc);
   — при возврате к упаковке перечень и прежде открытые записи берутся
     из памяти, а за нехватающим (если такое понадобится) идём в службу
     (rememberedArc).
   ============================================================ */

import { pvArcAdd } from './pvstore.js';

/* Запоминаем открытые записи упаковки: как только запись прочитана — она у нас. */
export function withRememberArc(handle, key) {
  if (!handle || !handle.readEntry || handle.__remembered) return handle;
  const orig = handle.readEntry.bind(handle);
  handle.readEntry = async (nm) => {
    const b = await orig(nm);
    if (b && b.length) pvArcAdd(key, String(nm), b);
    return b;
  };
  handle.__remembered = true;
  return handle;
}

/* Упаковка из памяти: перечень и открытые записи уже есть, а за нехватающим
   (если понадобится) сходим в службу. live — как собрать живой разбор. */
export function rememberedArc(cached, key, live) {
  const store = Object.assign({}, (cached && cached.bytes) || {});
  let liveP = null;
  const getLive = () => {
    if (!liveP) liveP = Promise.resolve().then(() => (live ? live() : null)).catch(() => null);
    return liveP;
  };
  return {
    entries: ((cached && cached.list) || []).map((x) => Object.assign({}, x)),
    unpacked: (cached && cached.unpacked) || 0,
    partial: !!(cached && cached.part),
    whole: !(cached && cached.part),
    byServer: true, remembered: true,
    readEntry: async (nm) => {
      const n = String(nm);
      if (store[n]) return store[n];
      const lr = await getLive();
      if (!lr || !lr.readEntry) return null;
      let b = null;
      try { b = await lr.readEntry(nm); } catch (e) { b = null; }
      if (b && b.length) { store[n] = b; pvArcAdd(key, n, b); }
      return b;
    }
  };
}
